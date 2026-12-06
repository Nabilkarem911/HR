const express = require('express');
const { query, queryOne, queryAll } = require('../config/db');
const { rbacMiddleware, permMonitor } = require('../middleware/rbac');
const { maskSalary, maskPii, paginate } = require('../utils/helpers');
const { validateBody } = require('../middleware/validate');
const { auditLog } = require('../middleware/auditLog');

const router = express.Router();

// Phase 1B: monitor view-permission gaps on GETs (logs only, never blocks)
router.use(permMonitor('employees'));

// ── Org reference validation: ensure branch/department/position belong to the employee's company ──
async function validateOrgReferences(companyId, branchId, departmentId, jobPositionId) {
  if (!companyId) return null;

  if (branchId) {
    const branch = await queryOne('SELECT company_id FROM branches WHERE id = $1 AND deleted_at IS NULL', [branchId]);
    if (!branch) return 'Branch not found';
    if (branch.company_id !== companyId) return 'Branch must belong to the same company';
  }

  if (departmentId) {
    const dept = await queryOne('SELECT company_id FROM departments WHERE id = $1 AND deleted_at IS NULL', [departmentId]);
    if (!dept) return 'Department not found';
    if (dept.company_id !== companyId) return 'Department must belong to the same company';
  }

  if (jobPositionId) {
    const pos = await queryOne('SELECT company_id FROM job_positions WHERE id = $1 AND deleted_at IS NULL', [jobPositionId]);
    if (!pos) return 'Job position not found';
    if (pos.company_id !== companyId) return 'Job position must belong to the same company';
  }

  return null;
}

// ── Manager reference validation: prevent self-ref, cross-company, and circular chains ──
async function validateManagerReference(employeeId, managerId, companyId) {
  if (!managerId) return null;

  // Self-reference
  if (employeeId && managerId === employeeId) {
    return 'Employee cannot be their own manager';
  }

  // Manager exists and belongs to same company
  const manager = await queryOne('SELECT company_id, deleted_at FROM employees WHERE id = $1', [managerId]);
  if (!manager) return 'Manager not found';
  if (manager.deleted_at) return 'Manager is archived';
  if (companyId && manager.company_id !== companyId) {
    return 'Manager must belong to the same company';
  }

  // Circular chain detection: walk up the manager chain from the proposed manager
  // If we reach the employee being updated, it's a cycle.
  if (employeeId) {
    let current = managerId;
    const visited = new Set([employeeId]);
    let depth = 0;
    const MAX_DEPTH = 50; // safety limit

    while (current && depth < MAX_DEPTH) {
      if (visited.has(current)) {
        return 'Circular reporting chain detected';
      }
      visited.add(current);
      const row = await queryOne('SELECT manager_id FROM employees WHERE id = $1', [current]);
      if (!row) break;
      current = row.manager_id;
      depth++;
    }
  }

  return null;
}

// ── GET /api/employees (list with filters) ──
router.get('/', async (req, res, next) => {
  if (!req.user.hasPerm('employees', 'view')) {
    return res.status(403).json({ error: 'Forbidden: insufficient permissions' });
  }
  getList(req, res, next);
});

async function getList(req, res, next) {
  try {
    const { search, status, company_id } = req.query;
    const params = [];
    let where = ['e.deleted_at IS NULL'];
    let idx = 1;

    if (search) {
      where.push(`(e.first_name ILIKE $${idx} OR e.last_name ILIKE $${idx} OR e.email ILIKE $${idx} OR e.emp_code ILIKE $${idx} OR e.iqama_number ILIKE $${idx})`);
      params.push(`%${search}%`);
      idx++;
    }
    if (status) { where.push(`e.status = $${idx}`); params.push(status); idx++; }
    if (company_id) { where.push(`e.company_id = $${idx}`); params.push(company_id); idx++; }

    if (req.user.role !== 'super_admin' && req.user.company_id) {
      where.push(`e.company_id = $${idx}`); params.push(req.user.company_id); idx++;
    }

    const sql = `SELECT e.*, c.name as company_name, b.name as branch_name, d.name as department_name, j.title as job_position_title, m.first_name as manager_first_name, m.last_name as manager_last_name FROM employees e LEFT JOIN companies c ON e.company_id = c.id LEFT JOIN branches b ON e.branch_id = b.id LEFT JOIN departments d ON e.department_id = d.id LEFT JOIN job_positions j ON e.job_position_id = j.id LEFT JOIN employees m ON e.manager_id = m.id WHERE ${where.join(' AND ')} ORDER BY e.created_at DESC`;
    const { page, limit, offset } = paginate(req);
    const countRow = await queryOne(`SELECT COUNT(*) as count FROM employees e WHERE ${where.join(' AND ')}`, params);
    const rows = await queryAll(`${sql} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);

    const shouldHide = req.user.hasPerm('employees', 'hide_salary');
    const shouldHidePii = req.user.hasPerm('employees', 'hide_pii');
    const data = rows.map(r => {
      const row = { ...r, companies: { name: r.company_name } };
      delete row.company_name;
      return maskPii(maskSalary(row, shouldHide), shouldHidePii);
    });

    res.json({ data, total: parseInt(countRow?.count || 0), page, limit });
  } catch (err) { next(err); }
}

// ── GET /api/employees/:id ──
router.get('/:id', async (req, res, next) => {
  try {
    const emp = await queryOne(
      `SELECT e.*, c.name as company_name, b.name as branch_name, d.name as department_name, j.title as job_position_title, m.first_name as manager_first_name, m.last_name as manager_last_name FROM employees e LEFT JOIN companies c ON e.company_id = c.id LEFT JOIN branches b ON e.branch_id = b.id LEFT JOIN departments d ON e.department_id = d.id LEFT JOIN job_positions j ON e.job_position_id = j.id LEFT JOIN employees m ON e.manager_id = m.id WHERE e.id = $1 AND e.deleted_at IS NULL`,
      [req.params.id]
    );
    if (!emp) return res.status(404).json({ error: 'Employee not found' });

    if (req.user.role !== 'super_admin' && req.user.company_id && emp.company_id !== req.user.company_id) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const shouldHide = req.user.hasPerm('employees', 'hide_salary');
    const shouldHidePii = req.user.hasPerm('employees', 'hide_pii');
    const row = { ...emp, companies: { name: emp.company_name } };
    delete row.company_name;
    res.json({ data: maskPii(maskSalary(row, shouldHide), shouldHidePii) });
  } catch (err) { next(err); }
});

// ── POST /api/employees ──
function buildEmpCode(buildingNumber, empNumber) {
  const suffix = String(empNumber).padStart(3, '0');
  return buildingNumber != null ? `${buildingNumber}-${suffix}` : suffix;
}

router.post('/', rbacMiddleware('employees', 'add'), validateBody(['first_name', 'last_name']), auditLog('employees'), async (req, res, next) => {
  try {
    const b = req.body;
    // Company scope: non-super users can only create employees inside their own company
    if (req.user.role !== 'super_admin') {
      if (!req.user.company_id) {
        return res.status(403).json({ error: 'Company scope is required' });
      }
      if (b.company_id && b.company_id !== req.user.company_id) {
        return res.status(403).json({ error: 'Access denied' });
      }
    }
    const companyId = req.user.role === 'super_admin' ? (b.company_id || null) : req.user.company_id;
    const { n: empNumber } = await queryOne("SELECT nextval('employees_emp_number_seq') as n");
    let buildingNumber = null;
    if (companyId) {
      const company = await queryOne('SELECT building_number FROM companies WHERE id = $1 AND deleted_at IS NULL', [companyId]);
      if (company) buildingNumber = company.building_number;
    }
    const empCode = buildEmpCode(buildingNumber, empNumber);
    const email = b.email && b.email.trim() ? b.email.trim() : null;

    // Validate org references belong to the employee's company
    const orgError = await validateOrgReferences(companyId, b.branch_id || null, b.department_id || null, b.job_position_id || null);
    if (orgError) return res.status(400).json({ error: orgError });

    // Validate manager reference (self-ref, cross-company, circular chain)
    const managerError = await validateManagerReference(null, b.manager_id || null, companyId);
    if (managerError) return res.status(400).json({ error: managerError });

    const row = await queryOne(
      `INSERT INTO employees (emp_code, emp_number, first_name, last_name, email, phone, position, job_title, basic_salary, contract_salary, social_insurance_amount, hire_date, join_date, status, company_id, iqama_number, nationality, iqama_profession, branch_id, department_id, job_position_id, manager_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING *`,
      [empCode, empNumber, b.first_name, b.last_name, email, b.phone || null, b.position || null, b.job_title || null, b.basic_salary || 0, b.contract_salary || null, b.social_insurance_amount || 0, b.hire_date || null, b.hire_date || null, b.status || 'active', companyId, b.iqama_number || null, b.nationality || null, b.iqama_profession || null, b.branch_id || null, b.department_id || null, b.job_position_id || null, b.manager_id || null]
    );
    res.status(201).json({ data: row });
  } catch (err) {
    if (err.code === '23505' && (err.constraint === 'employees_email_key' || err.constraint === 'idx_employees_email_unique')) {
      return res.status(409).json({ error: 'هذا البريد الإلكتروني مستخدم بالفعل' });
    }
    next(err);
  }
});

// ── PUT /api/employees/:id ──
router.put('/:id', rbacMiddleware('employees', 'edit'), auditLog('employees'), async (req, res, next) => {
  try {
    const b = req.body;

    // Ownership: non-super users may only edit employees of their own company
    const target = await queryOne('SELECT company_id FROM employees WHERE id = $1 AND deleted_at IS NULL', [req.params.id]);
    if (!target) return res.status(404).json({ error: 'Employee not found' });
    if (req.user.role !== 'super_admin') {
      if (!req.user.company_id || target.company_id !== req.user.company_id) {
        return res.status(403).json({ error: 'Access denied' });
      }
      // Company reassignment is a cross-company operation — super_admin only
      if (b.company_id !== undefined && b.company_id !== target.company_id) {
        return res.status(403).json({ error: 'Access denied' });
      }
      delete b.company_id;
    }

    const columns = ['first_name', 'last_name', 'email', 'phone', 'position', 'job_title', 'basic_salary', 'contract_salary', 'social_insurance_amount', 'hire_date', 'join_date', 'status', 'company_id', 'iqama_number', 'nationality', 'iqama_profession', 'branch_id', 'department_id', 'job_position_id', 'manager_id'];
    const sets = [];
    const params = [];
    let idx = 1;

    for (const col of columns) {
      if (b[col] !== undefined) {
        if (col === 'email') {
          const emailVal = b[col] && b[col].trim ? b[col].trim() : b[col];
          params.push(emailVal || null);
        } else if (col === 'basic_salary' || col === 'contract_salary' || col === 'social_insurance_amount') {
          const num = b[col] === '' ? null : (isNaN(parseFloat(b[col])) ? null : parseFloat(b[col]));
          params.push(num);
        } else {
          params.push(b[col] === '' ? null : b[col]);
        }
        sets.push(`${col} = $${idx++}`);
      }
    }

    if (sets.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    // Recompute emp_code if company changes, keeping the fixed employee serial
    if (b.company_id !== undefined) {
      const company = await queryOne('SELECT building_number FROM companies WHERE id = $1 AND deleted_at IS NULL', [b.company_id]);
      if (!company) return res.status(404).json({ error: 'Company not found' });
      const emp = await queryOne('SELECT emp_number FROM employees WHERE id = $1 AND deleted_at IS NULL', [req.params.id]);
      if (!emp) return res.status(404).json({ error: 'Employee not found' });
      sets.push(`emp_code = $${idx++}`);
      params.push(buildEmpCode(company.building_number, emp.emp_number));
    }

    // Validate org references belong to the employee's company
    if (b.branch_id !== undefined || b.department_id !== undefined || b.job_position_id !== undefined) {
      let effectiveCompanyId = b.company_id || null;
      if (!effectiveCompanyId) {
        const existing = await queryOne('SELECT company_id FROM employees WHERE id = $1 AND deleted_at IS NULL', [req.params.id]);
        if (!existing) return res.status(404).json({ error: 'Employee not found' });
        effectiveCompanyId = existing.company_id;
      }
      const orgError = await validateOrgReferences(
        effectiveCompanyId,
        b.branch_id !== undefined ? (b.branch_id || null) : null,
        b.department_id !== undefined ? (b.department_id || null) : null,
        b.job_position_id !== undefined ? (b.job_position_id || null) : null
      );
      if (orgError) return res.status(400).json({ error: orgError });
    }

    // Validate manager reference (self-ref, cross-company, circular chain)
    if (b.manager_id !== undefined) {
      let effectiveCompanyId = b.company_id || null;
      if (!effectiveCompanyId) {
        const existing = await queryOne('SELECT company_id FROM employees WHERE id = $1 AND deleted_at IS NULL', [req.params.id]);
        if (!existing) return res.status(404).json({ error: 'Employee not found' });
        effectiveCompanyId = existing.company_id;
      }
      const managerError = await validateManagerReference(req.params.id, b.manager_id || null, effectiveCompanyId);
      if (managerError) return res.status(400).json({ error: managerError });
    }

    params.push(req.params.id);
    const row = await queryOne(
      `UPDATE employees SET ${sets.join(', ')} WHERE id=$${idx} AND deleted_at IS NULL RETURNING *`,
      params
    );
    if (!row) return res.status(404).json({ error: 'Employee not found' });
    res.json({ data: row });
  } catch (err) {
    if (err.code === '23505' && (err.constraint === 'employees_email_key' || err.constraint === 'idx_employees_email_unique')) {
      return res.status(409).json({ error: 'هذا البريد الإلكتروني مستخدم بالفعل' });
    }
    next(err);
  }
});

// ── DELETE /api/employees/:id (soft delete) ──
router.delete('/:id', rbacMiddleware('employees', 'delete'), auditLog('employees'), async (req, res, next) => {
  try {
    const target = await queryOne('SELECT company_id, deleted_at FROM employees WHERE id = $1', [req.params.id]);
    if (!target || target.deleted_at) return res.status(404).json({ error: 'Employee not found' });
    if (req.user.role !== 'super_admin') {
      if (!req.user.company_id || target.company_id !== req.user.company_id) {
        return res.status(403).json({ error: 'Access denied' });
      }
    }
    await query(`UPDATE employees SET deleted_at = NOW() WHERE id = $1`, [req.params.id]);
    res.json({ message: 'Employee archived' });
  } catch (err) { next(err); }
});

// ── POST /api/employees/:id/restore (undo soft delete) ──
router.post('/:id/restore', rbacMiddleware('employees', 'edit'), auditLog('employees'), async (req, res, next) => {
  try {
    const target = await queryOne('SELECT company_id, deleted_at FROM employees WHERE id = $1', [req.params.id]);
    if (!target || !target.deleted_at) return res.status(404).json({ error: 'Employee not found or not archived' });
    if (req.user.role !== 'super_admin') {
      if (!req.user.company_id || target.company_id !== req.user.company_id) {
        return res.status(403).json({ error: 'Access denied' });
      }
    }
    const row = await queryOne('UPDATE employees SET deleted_at = NULL WHERE id = $1 RETURNING *', [req.params.id]);
    res.json({ data: row });
  } catch (err) { next(err); }
});

module.exports = router;

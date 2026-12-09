const { Company, CompanyValue, CompanyNote, CompanyStatusHistory, User, Case, CaseField, CompanyTemplate, Notification, CompanyStatus } = require('../models');
const { sequelize } = require('../config/database');
const { Op } = require('sequelize');
const {
  buildReviewerAssignmentConditions,
  getSelectedTemplatesInclude,
  isDataReviewApprovedStatus,
  isDataReviewRejectedStatus,
  isExcelDataReviewStatus,
  isDigitalFormsReviewStatus,
  EXCEL_DATA_REVIEW_STATUSES,
  COMPANY_WORKFLOW_STATUS,
  enrichCompanyTemplateReviewer,
  getEffectiveTemplateReviewerId
} = require('../utils/reviewAssignment');
const {
  getTemplateReviewerInclude,
  isTemplateReviewerColumnAvailable,
  isOwnerReplyColumnAvailable
} = require('../utils/companySchemaFeatures');
const { recordCompanyStatusChange } = require('../utils/companyStatusHistory');

const DEFAULT_COMPANY_STATUSES = [
  { name: 'Pending', value: 'pending', color: '#f59e0b' },
  { name: 'In Progress', value: 'in_progress', color: '#2563eb' },
  { name: 'In Review', value: 'in_review', color: '#7c3aed' },
  { name: 'Completed', value: 'completed', color: '#16a34a' },
  { name: 'Rejected', value: 'rejected', color: '#dc2626' }
];

const ensureCompanyStatusDefaults = async () => {
  // Only seed on empty table — never recreate statuses an admin deleted
  const existingCount = await CompanyStatus.count();
  if (existingCount > 0) return;

  for (const status of DEFAULT_COMPANY_STATUSES) {
    await CompanyStatus.findOrCreate({
      where: { value: status.value },
      defaults: status
    });
  }
};

const normalizeCompanyStatus = (status) =>
  String(status || '').toLowerCase().replace(/[\s-]+/g, '_').trim();

const getUserRoles = (user) => {
  if (!user?.role) return [];
  const roles = Array.isArray(user.role) ? user.role : [user.role];
  return roles.map((r) => String(r).toLowerCase().trim());
};

const canEditCompanyInReview = (user, company) => {
  const roles = getUserRoles(user);
  const isReviewer = roles.includes('data_reviewer') || roles.includes('template_reviewer');
  const isAssignedReviewer =
    company.assigned_to != null && Number(company.assigned_to) === Number(user.id);
  return isReviewer && isAssignedReviewer;
};

const isDataReviewerUser = (user) => getUserRoles(user).includes('data_reviewer');

const getCompanyOwnerIdsForReview = (company) => {
  const ids = new Set();
  [company.assigned_to, company.created_by].forEach((id) => {
    if (id != null && id !== '') ids.add(Number(id));
  });
  return ids;
};

const getExcludedIdsForDataReview = (company, requestUserId = null) => {
  const ids = getCompanyOwnerIdsForReview(company);
  if (company.template_reviewer_id != null) {
    ids.add(Number(company.template_reviewer_id));
  }
  if (requestUserId != null) {
    ids.add(Number(requestUserId));
  }
  return ids;
};

const fetchEligibleDataReviewers = async (company, requestUserId = null) => {
  const allUsers = await User.findAll({
    attributes: ['id', 'name', 'email', 'role']
  });
  const excludedIds = getExcludedIdsForDataReview(company, requestUserId);
  return allUsers
    .filter((user) => isDataReviewerUser(user) && !excludedIds.has(Number(user.id)))
    .sort((a, b) => Number(a.id) - Number(b.id));
};

const pickRoundRobinReviewerId = async (eligibleReviewers) => {
  if (!eligibleReviewers.length) return null;
  const eligibleIds = eligibleReviewers.map((r) => Number(r.id));
  if (eligibleIds.length === 1) return eligibleIds[0];

  const lastAssignedCompany = await Company.findOne({
    where: {
      status: { [Op.in]: EXCEL_DATA_REVIEW_STATUSES },
      assigned_to: { [Op.in]: eligibleIds }
    },
    order: [['updated_at', 'DESC']],
    attributes: ['assigned_to']
  });

  if (!lastAssignedCompany?.assigned_to) {
    return eligibleIds[0];
  }

  const lastReviewerId = Number(lastAssignedCompany.assigned_to);
  const lastIndex = eligibleIds.indexOf(lastReviewerId);
  if (lastIndex === -1) return eligibleIds[0];
  return eligibleIds[(lastIndex + 1) % eligibleIds.length];
};

const companyHasWorkData = async (companyId) => {
  const values = await CompanyValue.findAll({
    where: { company_id: companyId },
    attributes: ['field_value']
  });
  return values.some((row) => {
    const value = row.field_value;
    if (value === null || value === undefined) return false;
    return String(value).trim() !== '';
  });
};

// Get all companies (with optional filters)
const getAllCompanies = async (req, res) => {
  try {
    const {
      assigned_to,
      template_reviewer_id,
      status,
      case_id,
      include_rejected_by,
      rejection_type,
      review_type
    } = req.query;
    
    let whereClause = {};
    const reviewerIdForRejections = parseInt(assigned_to || template_reviewer_id, 10);
    
    // If include_rejected_by is true, find companies rejected by this reviewer via notifications
    if (include_rejected_by === 'true' && reviewerIdForRejections) {
      const reviewerId = reviewerIdForRejections;
      
      try {
        const rejectionTypes =
          rejection_type === 'template'
            ? ['template_review_rejected']
            : rejection_type === 'data'
            ? ['data_review_rejected']
            : ['data_review_rejected', 'template_review_rejected'];

        // Find all rejection notifications where this reviewer rejected the company
        const rejectionNotifications = await Notification.findAll({
          where: {
            type: { [Op.in]: rejectionTypes }
          },
          attributes: ['company_id', 'metadata'],
          raw: false // Get Sequelize instances to access metadata properly
        });
        
        // Filter notifications where reviewer_id matches and extract company IDs
        const rejectedCompanyIds = [];
        rejectionNotifications.forEach(notif => {
          try {
            const metadata = notif.metadata;
            if (
              metadata &&
              typeof metadata === 'object' &&
              Number(metadata.reviewer_id) === reviewerId &&
              notif.company_id
            ) {
              rejectedCompanyIds.push(notif.company_id);
            }
          } catch (err) {
            console.warn('Error processing notification metadata:', err);
          }
        });
        
        // Remove duplicates
        const uniqueRejectedIds = [...new Set(rejectedCompanyIds)];
        
        // Build the where clause (segregate data vs template review when review_type is set)
        const assignmentConditions = buildReviewerAssignmentConditions({
          assigned_to,
          template_reviewer_id,
          review_type
        });
        const conditions = assignmentConditions.map((condition) => {
          if (status && status !== 'rejected') {
            return { ...condition, status };
          }
          return condition;
        });
        
        // Add rejected companies condition if any exist
        if (uniqueRejectedIds.length > 0) {
          const rejectedCondition = { 
            id: { [Op.in]: uniqueRejectedIds }, 
            status: {
              [Op.in]:
                rejection_type === 'template'
                  ? ['rejected']
                  : rejection_type === 'data'
                  ? ['rejected', 'excel_rectification']
                  : ['rejected', 'excel_rectification']
            }
          };
          if (!status || status === 'rejected' || status === 'excel_rectification') {
            conditions.push(rejectedCondition);
          }
        }
        
        // Combine conditions with OR
        if (conditions.length > 1) {
          whereClause[Op.or] = conditions;
        } else if (conditions.length === 1) {
          Object.assign(whereClause, conditions[0]);
        }
      } catch (notifError) {
        console.error('Error fetching rejection notifications:', notifError);
        // Fallback to assigned / template reviewer filters
        const fallbackConditions = buildReviewerAssignmentConditions({
          assigned_to,
          template_reviewer_id,
          review_type
        });
        if (fallbackConditions.length > 1) {
          whereClause[Op.or] = fallbackConditions;
        } else if (fallbackConditions.length === 1) {
          Object.assign(whereClause, fallbackConditions[0]);
        }
        if (status) whereClause.status = status;
      }
    } else {
      if (assigned_to || template_reviewer_id) {
        const conditions = buildReviewerAssignmentConditions({
          assigned_to,
          template_reviewer_id,
          review_type
        });
        if (conditions.length > 1) {
          whereClause[Op.or] = conditions;
        } else if (conditions.length === 1) {
          Object.assign(whereClause, conditions[0]);
        }
      }
      if (status) whereClause.status = status;
    }
    
    // Apply case_id filter (applies to all conditions)
    if (case_id) whereClause.case_id = parseInt(case_id);
    
    // Always include selected templates so template-review queue can be classified
    // from review_status (company.status stays "completed" after data review).
    const companies = await Company.findAll({
      where: whereClause,
      include: [
        {
          model: User,
          as: 'assignedUser',
          attributes: ['id', 'name', 'email']
        },
        {
          model: User,
          as: 'createdByUser',
          attributes: ['id', 'name', 'email']
        },
        getTemplateReviewerInclude(User),
        {
          model: Case,
          as: 'case',
          attributes: ['id', 'case_id', 'case_title', 'client_name']
        },
        getSelectedTemplatesInclude(CompanyTemplate)
      ].filter(Boolean),
      order: [['createdAt', 'DESC']]
    });

    // Deduplicate when OR conditions return the same company twice
    const uniqueCompanies = [];
    const seenIds = new Set();
    for (const company of companies) {
      if (!seenIds.has(company.id)) {
        seenIds.add(company.id);
        uniqueCompanies.push(enrichCompanyTemplateReviewer(company));
      }
    }

    res.json({ companies: uniqueCompanies });
  } catch (error) {
    console.error('Error fetching companies:', error);
    console.error('Error stack:', error.stack);
    res.status(500).json({ 
      error: 'Failed to fetch companies',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Get all companies for a specific case
const getCompaniesByCase = async (req, res) => {
  try {
    const { caseId } = req.params;
    
    const companies = await Company.findAll({
      where: { case_id: caseId },
      include: [
        {
          model: User,
          as: 'assignedUser',
          attributes: ['id', 'name', 'email']
        },
        {
          model: User,
          as: 'createdByUser',
          attributes: ['id', 'name', 'email']
        },
        getTemplateReviewerInclude(User)
      ].filter(Boolean),
      order: [['createdAt', 'DESC']]
    });

    res.json({
      companies: companies.map((company) => enrichCompanyTemplateReviewer(company))
    });
  } catch (error) {
    console.error('Error fetching companies:', error);
    res.status(500).json({ error: 'Failed to fetch companies' });
  }
};

// Create a new company for a case
const createCompany = async (req, res) => {
  try {
    const { case_id, company_name, assigned_to } = req.body;
    const created_by = req.user.id;

    // Check if case exists
    const caseExists = await Case.findByPk(case_id);
    if (!caseExists) {
      return res.status(404).json({ error: 'Case not found' });
    }

    // Create the company. Start at "Excel Preparation" (first workflow stage)
    // instead of the legacy generic "pending" so the status is consistent
    // across environments regardless of company-status master naming.
    const company = await Company.create({
      case_id,
      company_name,
      created_by,
      assigned_to: assigned_to || null,
      status: COMPANY_WORKFLOW_STATUS.EXCEL_PREPARATION
    });

    await recordCompanyStatusChange({
      companyId: company.id,
      fromStatus: null,
      toStatus: COMPANY_WORKFLOW_STATUS.EXCEL_PREPARATION,
      changedBy: created_by,
      changeSource: 'create',
      note: 'Company created — started at Excel Preparation'
    });

    // Fetch the created company with user details
    const createdCompany = await Company.findByPk(company.id, {
      include: [
        {
          model: User,
          as: 'assignedUser',
          attributes: ['id', 'name', 'email']
        }
      ]
    });

    res.status(201).json({ 
      message: 'Company created successfully',
      company: createdCompany 
    });
  } catch (error) {
    console.error('Error creating company:', error);
    res.status(500).json({ error: 'Failed to create company' });
  }
};

// Get company details with values
const getCompanyDetails = async (req, res) => {
  try {
    const { companyId } = req.params;
    
    const company = await Company.findByPk(companyId, {
      include: [
        {
          model: User,
          as: 'assignedUser',
          attributes: ['id', 'name', 'email']
        },
        getTemplateReviewerInclude(User),
        {
          model: Case,
          as: 'case',
          attributes: ['id', 'case_id', 'case_title', 'client_name']
        }
      ].filter(Boolean)
    });

    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    res.json({ company: enrichCompanyTemplateReviewer(company) });
  } catch (error) {
    console.error('Error fetching company details:', error);
    res.status(500).json({ error: 'Failed to fetch company details' });
  }
};

// Get company values (case fields for this company)
const getCompanyValues = async (req, res) => {
  try {
    const { companyId } = req.params;
    
    // Check if company exists
    const company = await Company.findByPk(companyId);
    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    const requiredExcelFields = [
      { field_key: 'Occupation C1', field_label: 'Occupation C1', field_type: 'text', field_category: 'client_info', display_order: 14.2 },
      { field_key: 'Occupation C2', field_label: 'Occupation C2', field_type: 'text', field_category: 'joint_holder_1', display_order: 44.2 },
      { field_key: 'Occupation C3', field_label: 'Occupation C3', field_type: 'text', field_category: 'joint_holder_2', display_order: 74.2 },
      { field_key: 'Total Shares in Words', field_label: 'Total Shares in Words', field_type: 'text', field_category: 'company_info', display_order: 121.5 },
      { field_key: 'RTA City', field_label: 'RTA City', field_type: 'text', field_category: 'company_info', display_order: 124.2 },
      { field_key: 'RTA PIN', field_label: 'RTA PIN', field_type: 'text', field_category: 'company_info', display_order: 124.4 },
      { field_key: 'DP ID', field_label: 'DP ID', field_type: 'text', field_category: 'demat_info', display_order: 90.1 },
      { field_key: 'Client ID', field_label: 'Client ID', field_type: 'text', field_category: 'demat_info', display_order: 90.2 },
    ];
    for (const fieldData of requiredExcelFields) {
      await CaseField.findOrCreate({
        where: { field_key: fieldData.field_key },
        defaults: fieldData
      });
    }

    // Get all case fields
    const caseFields = await CaseField.findAll({
      order: [['field_category', 'ASC'], ['display_order', 'ASC']]
    });

    // Get existing values for this company
    const companyValues = await CompanyValue.findAll({
      where: { company_id: companyId }
    });

    // Create a map of field values, reviewer comments, and owner replies
    const valuesMap = {};
    const commentsMap = {};
    const repliesMap = {};
    companyValues.forEach(value => {
      valuesMap[value.field_key] = value.field_value;
      if (value.reviewer_comment) {
        commentsMap[value.field_key] = value.reviewer_comment;
      }
      if (value.owner_reply) {
        repliesMap[value.field_key] = value.owner_reply;
      }
    });

    // Combine fields with their values, comments, and replies
    const fieldsWithValues = caseFields.map(field => ({
      ...field.toJSON(),
      field_value: valuesMap[field.field_key] || '',
      reviewer_comment: commentsMap[field.field_key] || null,
      owner_reply: repliesMap[field.field_key] || null
    }));

    res.json({ fields: fieldsWithValues });
  } catch (error) {
    console.error('Error fetching company values:', error);
    res.status(500).json({ error: 'Failed to fetch company values' });
  }
};

// Update company values
const updateCompanyValues = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { field_values } = req.body;
    const last_updated_by = req.user.id;

    // Check if company exists
    const company = await Company.findByPk(companyId);
    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    if (
      isExcelDataReviewStatus(company.status) &&
      !canEditCompanyInReview(req.user, company)
    ) {
      return res.status(403).json({
        error: 'Company is locked while under Excel/data review. Wait for the reviewer to update the status.'
      });
    }

    // Update or create each field value
    for (const fieldValue of field_values) {
      const { field_key, field_value } = fieldValue;
      
      await CompanyValue.upsert({
        company_id: companyId,
        field_key,
        field_value,
        last_updated_by
      });
    }

    res.json({ message: 'Company values updated successfully' });
  } catch (error) {
    console.error('Error updating company values:', error);
    res.status(500).json({ error: 'Failed to update company values' });
  }
};

// Update company status
const updateCompanyStatus = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { status, assigned_to } = req.body;

    const company = await Company.findByPk(companyId);
    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    const roles = getUserRoles(req.user);
    const isAdmin = roles.includes('admin');
    const isSuperAdmin = roles.includes('super_admin');
    const isEmployeeOrSales = roles.includes('employee') || roles.includes('sales');
    // Super Admin / Admin may change company status at any time; employees stay locked in Excel review
    if (
      !isAdmin &&
      !isSuperAdmin &&
      isExcelDataReviewStatus(company.status) &&
      isEmployeeOrSales &&
      !canEditCompanyInReview(req.user, company)
    ) {
      return res.status(403).json({
        error: 'Company status cannot be changed while it is under Excel/data review.'
      });
    }

    const updateData = {};
    const previousStatus = company.status;
    if (status !== undefined) {
      await ensureCompanyStatusDefaults();
      const normalizedStatus = String(status).trim().toLowerCase();
      const validStatus = await CompanyStatus.findOne({
        where: { value: normalizedStatus, is_active: true }
      });

      if (!validStatus) {
        return res.status(400).json({
          error: 'Invalid company status. Please select an active status from admin configuration.'
        });
      }

      updateData.status = normalizedStatus;
    }
    if (assigned_to !== undefined) {
      updateData.assigned_to = assigned_to || null;
    }

    await company.update(updateData);

    if (updateData.status) {
      const changeNote = isSuperAdmin
        ? 'Status updated by Super Admin'
        : isAdmin
          ? 'Status updated by Admin'
          : 'Status updated from Case Companies';
      await recordCompanyStatusChange({
        companyId: company.id,
        fromStatus: previousStatus,
        toStatus: updateData.status,
        changedBy: req.user?.id,
        changeSource: isSuperAdmin ? 'super_admin' : 'manual',
        note: changeNote
      });
    }

    // Fetch updated company with user details
    const updatedCompany = await Company.findByPk(companyId, {
      include: [
        {
          model: User,
          as: 'assignedUser',
          attributes: ['id', 'name', 'email']
        }
      ]
    });

    res.json({ 
      message: 'Company updated successfully',
      company: updatedCompany 
    });
  } catch (error) {
    console.error('Error updating company status:', error);
    res.status(500).json({ error: 'Failed to update company status' });
  }
};

// Delete company
const deleteCompany = async (req, res) => {
  try {
    const { companyId } = req.params;

    const company = await Company.findByPk(companyId);
    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    // Delete associated company values first
    await CompanyValue.destroy({
      where: { company_id: companyId }
    });

    // Delete the company
    await company.destroy();

    res.json({ message: 'Company deleted successfully' });
  } catch (error) {
    console.error('Error deleting company:', error);
    res.status(500).json({ error: 'Failed to delete company' });
  }
};

// Add dynamic joint holder fields
const addJointHolder = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { jointHolderNumber } = req.body; // e.g., 4, 5, 6, etc.
    const last_updated_by = req.user.id;

    // Check if company exists
    const company = await Company.findByPk(companyId);
    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    // Validate joint holder number (should be 4 or higher since C1, C2, C3 already exist)
    if (jointHolderNumber < 4) {
      return res.status(400).json({ 
        error: 'Joint holder number must be 4 or higher (C1, C2, C3 already exist)' 
      });
    }

    const cnSuffix = `C${jointHolderNumber}`;
    
    // Define the field templates for joint holders
    const jointHolderFields = [
      // Personal Information
      { field_key: `Name as per Aadhar ${cnSuffix}`, field_label: `Name as per Aadhar ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 1 },
      { field_key: `Name as per PAN ${cnSuffix}`, field_label: `Name as per PAN ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 2 },
      { field_key: `Name as per CML ${cnSuffix}`, field_label: `Name as per CML ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 3 },
      { field_key: `Name as per Bank ${cnSuffix}`, field_label: `Name as per Bank ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 4 },
      { field_key: `Name as per Passport ${cnSuffix}`, field_label: `Name as per Passport ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 5 },
      { field_key: `Name as per Succession/WILL/LHA ${cnSuffix}`, field_label: `Name as per Succession/WILL/LHA ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 6 },
      { field_key: `Name as per Cert ${cnSuffix}`, field_label: `Name as per Cert ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 7 },
      { field_key: `PAN ${cnSuffix}`, field_label: `PAN ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 8 },
      { field_key: `Mobile No ${cnSuffix}`, field_label: `Mobile No ${cnSuffix}`, field_type: 'phone', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 9 },
      { field_key: `Email ID ${cnSuffix}`, field_label: `Email ID ${cnSuffix}`, field_type: 'email', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 10 },
      { field_key: `DOB ${cnSuffix}`, field_label: `DOB ${cnSuffix}`, field_type: 'date', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 11 },
      { field_key: `Father Name ${cnSuffix}`, field_label: `Father Name ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 12 },
      { field_key: `Age ${cnSuffix}`, field_label: `Age ${cnSuffix}`, field_type: 'number', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 13 },
      { field_key: `Deceased Relation ${cnSuffix}`, field_label: `Deceased Relation ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 14 },
      { field_key: `Occupation ${cnSuffix}`, field_label: `Occupation ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 14.2 },
      { field_key: `Address ${cnSuffix}`, field_label: `Address ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 15 },
      { field_key: `PIN ${cnSuffix}`, field_label: `PIN ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 16 },
      { field_key: `Old Address ${cnSuffix}`, field_label: `Old Address ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}`, display_order: 1000 + (jointHolderNumber * 100) + 17 },

      // Banking Information
      { field_key: `Bank AC Type ${cnSuffix}`, field_label: `Bank AC Type ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}_banking`, display_order: 1000 + (jointHolderNumber * 100) + 18 },
      { field_key: `Bank Name ${cnSuffix}`, field_label: `Bank Name ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}_banking`, display_order: 1000 + (jointHolderNumber * 100) + 19 },
      { field_key: `Bank AC ${cnSuffix}`, field_label: `Bank AC ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}_banking`, display_order: 1000 + (jointHolderNumber * 100) + 20 },
      { field_key: `Bank Branch ${cnSuffix}`, field_label: `Bank Branch ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}_banking`, display_order: 1000 + (jointHolderNumber * 100) + 21 },
      { field_key: `IFSC ${cnSuffix}`, field_label: `IFSC ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}_banking`, display_order: 1000 + (jointHolderNumber * 100) + 22 },
      { field_key: `Bank Address ${cnSuffix}`, field_label: `Bank Address ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}_banking`, display_order: 1000 + (jointHolderNumber * 100) + 23 },
      { field_key: `MICR ${cnSuffix}`, field_label: `MICR ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}_banking`, display_order: 1000 + (jointHolderNumber * 100) + 24 },
      { field_key: `A/C Open Date ${cnSuffix}`, field_label: `A/C Open Date ${cnSuffix}`, field_type: 'date', field_category: `joint_holder_${jointHolderNumber}_banking`, display_order: 1000 + (jointHolderNumber * 100) + 25 },
      { field_key: `Bank City ${cnSuffix}`, field_label: `Bank City ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}_banking`, display_order: 1000 + (jointHolderNumber * 100) + 26 },
      { field_key: `Bank PIN ${cnSuffix}`, field_label: `Bank PIN ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}_banking`, display_order: 1000 + (jointHolderNumber * 100) + 27 },

      // DEMAT Account
      { field_key: `DEMAT AC ${cnSuffix}`, field_label: `DEMAT AC ${cnSuffix}`, field_type: 'text', field_category: `joint_holder_${jointHolderNumber}_demat`, display_order: 1000 + (jointHolderNumber * 100) + 28 },
    ];

    // Create case fields for this joint holder
    const createdFields = [];
    for (const fieldData of jointHolderFields) {
      const [field, created] = await CaseField.findOrCreate({
        where: { field_key: fieldData.field_key },
        defaults: fieldData
      });
      
      if (created) {
        createdFields.push(field);
      }
    }

    // Create empty company values for this joint holder
    const companyValues = [];
    for (const field of jointHolderFields) {
      const companyValue = await CompanyValue.create({
        company_id: companyId,
        field_key: field.field_key,
        field_value: '',
        last_updated_by
      });
      companyValues.push(companyValue);
    }

    res.status(201).json({
      message: `Joint Holder ${jointHolderNumber} added successfully`,
      jointHolderNumber,
      fieldsCreated: createdFields.length,
      companyValuesCreated: companyValues.length,
      fields: createdFields.map(f => ({
        field_key: f.field_key,
        field_label: f.field_label,
        field_category: f.field_category
      }))
    });

  } catch (error) {
    console.error('Error adding joint holder:', error);
    res.status(500).json({ error: 'Failed to add joint holder' });
  }
};

// Update reviewer comment for a specific field
const updateReviewerComment = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { field_key, reviewer_comment } = req.body;
    const reviewerId = req.user.id;

    // Validate required fields
    if (!field_key) {
      return res.status(400).json({ error: 'field_key is required' });
    }

    // Convert companyId to integer
    const companyIdInt = parseInt(companyId, 10);
    if (isNaN(companyIdInt)) {
      return res.status(400).json({ error: 'Invalid company ID' });
    }

    // Check if user is a data reviewer or template reviewer
    const reviewer = await User.findByPk(reviewerId);
    if (!reviewer) {
      return res.status(403).json({ error: 'User not found' });
    }
    
    // Handle roles as array or string (supporting both formats)
    const userRoles = Array.isArray(reviewer.role) ? reviewer.role : (reviewer.role ? [reviewer.role] : []);
    const isDataReviewer = userRoles.includes('data_reviewer');
    const isTemplateReviewer = userRoles.includes('template_reviewer');
    
    if (!isDataReviewer && !isTemplateReviewer) {
      return res.status(403).json({ error: 'Only data reviewers and template reviewers can add comments' });
    }

    // Check if company exists and is assigned to this reviewer
    const company = await Company.findByPk(companyIdInt);
    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    // Convert to integers for comparison to avoid type mismatch
    const assignedToInt = company.assigned_to ? parseInt(company.assigned_to, 10) : null;
    const reviewerIdInt = parseInt(reviewerId, 10);
    
    if (assignedToInt !== reviewerIdInt) {
      return res.status(403).json({ error: 'You can only comment on companies assigned to you' });
    }

    // Update or create company value with reviewer comment
    const [companyValue, created] = await CompanyValue.findOrCreate({
      where: {
        company_id: companyIdInt,
        field_key: field_key
      },
      defaults: {
        company_id: companyIdInt,
        field_key: field_key,
        field_value: '',
        last_updated_by: reviewerIdInt,
        reviewer_comment: reviewer_comment || null
      }
    });

    if (!created) {
      companyValue.reviewer_comment = reviewer_comment || null;
      if (!companyValue.reviewer_comment && isOwnerReplyColumnAvailable()) {
        companyValue.owner_reply = null;
      }
      companyValue.last_updated_by = reviewerIdInt;
      await companyValue.save();
    }

    res.json({
      message: 'Reviewer comment updated successfully',
      companyValue: companyValue.toJSON()
    });
  } catch (error) {
    console.error('Error updating reviewer comment:', error);
    res.status(500).json({ 
      error: 'Failed to update reviewer comment',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Update case owner reply to a reviewer comment for a specific field
const updateOwnerCommentReply = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { field_key, owner_reply } = req.body;
    const userId = parseInt(req.user.id, 10);

    if (!field_key) {
      return res.status(400).json({ error: 'field_key is required' });
    }

    const companyIdInt = parseInt(companyId, 10);
    if (isNaN(companyIdInt)) {
      return res.status(400).json({ error: 'Invalid company ID' });
    }

    if (!isOwnerReplyColumnAvailable()) {
      return res.status(503).json({
        error: 'Comment reply feature is unavailable until the owner_reply column is added to company_values.'
      });
    }

    const company = await Company.findByPk(companyIdInt);
    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    if (
      isExcelDataReviewStatus(company.status) &&
      !canEditCompanyInReview(req.user, company)
    ) {
      return res.status(403).json({
        error: 'Company is locked while under Excel/data review. Wait for the reviewer to send it back before replying.'
      });
    }

    const trimmedReply = typeof owner_reply === 'string' ? owner_reply.trim() : '';

    const companyValue = await CompanyValue.findOne({
      where: {
        company_id: companyIdInt,
        field_key
      }
    });

    if (!companyValue || !companyValue.reviewer_comment) {
      return res.status(404).json({ error: 'No reviewer comment found for this field' });
    }

    companyValue.owner_reply = trimmedReply || null;
    companyValue.last_updated_by = userId;
    await companyValue.save();

    res.json({
      message: 'Reply saved successfully',
      companyValue: companyValue.toJSON()
    });
  } catch (error) {
    console.error('Error updating owner comment reply:', error);
    res.status(500).json({
      error: 'Failed to save reply',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Approve company after review (Data Reviewer)
const approveCompanyReview = async (req, res) => {
  try {
    const { companyId } = req.params;
    const reviewerId = req.user.id;

    // Check if user is a data reviewer or template reviewer
    const reviewer = await User.findByPk(reviewerId);
    if (!reviewer) {
      return res.status(403).json({ error: 'User not found' });
    }
    
    // Handle roles as array or string (supporting both formats)
    const userRoles = Array.isArray(reviewer.role) ? reviewer.role : (reviewer.role ? [reviewer.role] : []);
    const isDataReviewer = userRoles.includes('data_reviewer');
    const isTemplateReviewer = userRoles.includes('template_reviewer');
    
    if (!isDataReviewer && !isTemplateReviewer) {
      return res.status(403).json({ error: 'Only data reviewers and template reviewers can approve companies' });
    }

    // Check if company exists and is assigned to this reviewer
    const company = await Company.findByPk(companyId);
    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    const isAssignedDataReviewer =
      isDataReviewer && Number(company.assigned_to) === Number(reviewerId);
    const isAssignedTemplateReviewer =
      isTemplateReviewer &&
      isTemplateReviewerColumnAvailable() &&
      Number(company.template_reviewer_id) === Number(reviewerId);

    if (!isAssignedDataReviewer && !isAssignedTemplateReviewer) {
      return res.status(403).json({ error: 'You can only approve companies assigned to you' });
    }

    const companyWithCase = await Company.findByPk(companyId, {
      include: [{
        model: Case,
        as: 'case',
        attributes: ['id', 'case_id', 'case_title', 'client_name']
      }]
    });

    const companyStatus = normalizeCompanyStatus(company.status);

    // Prefer template approval when this user is the template reviewer and data
    // review is already done (form_generation / completed). Prevents dual-role
    // reviewers from taking the data path and skipping template_review_approved.
    const shouldApproveTemplates =
      isAssignedTemplateReviewer &&
      (isDataReviewApprovedStatus(companyStatus) || !isAssignedDataReviewer);

    if (shouldApproveTemplates) {
      const selectedTemplates = await CompanyTemplate.findAll({
        where: { company_id: companyId, is_selected: true },
        attributes: ['id', 'template_name', 'review_status']
      });
      const normalize = (s) => String(s || '').toLowerCase().trim();
      const pending = selectedTemplates.filter((t) => {
        const status = normalize(t.review_status);
        return status !== 'done' && status !== 'need_to_improve';
      });
      if (pending.length > 0) {
        return res.status(400).json({
          error: `Cannot approve: ${pending.length} template(s) still Pending Review. Review all templates first.`,
          templates_pending_review: pending.map((t) => ({
            id: t.id,
            template_name: t.template_name
          }))
        });
      }
      const needingImprove = selectedTemplates.filter(
        (t) => normalize(t.review_status) === 'need_to_improve'
      );
      if (needingImprove.length > 0) {
        return res.status(400).json({
          error: `Cannot approve templates: ${needingImprove.length} template(s) marked Need to Improve. Send back for revision instead.`,
          templates_needing_improvement: needingImprove.map((t) => ({
            id: t.id,
            template_name: t.template_name
          }))
        });
      }
      const notDone = selectedTemplates.filter((t) => normalize(t.review_status) !== 'done');
      if (selectedTemplates.length === 0 || notDone.length > 0) {
        return res.status(400).json({
          error: 'Cannot approve until every selected template is marked Done.'
        });
      }
    }

    if (isAssignedDataReviewer && !shouldApproveTemplates) {
      // Excel/data approved → Form Generation (employee can select templates)
      const previousStatus = company.status;
      await company.update({ status: COMPANY_WORKFLOW_STATUS.FORM_GENERATION });
      await recordCompanyStatusChange({
        companyId: company.id,
        fromStatus: previousStatus,
        toStatus: COMPANY_WORKFLOW_STATUS.FORM_GENERATION,
        changedBy: req.user?.id,
        changeSource: 'data_approve',
        note: 'Data review approved'
      });

      if (company.created_by) {
        await Notification.create({
          user_id: company.created_by,
          company_id: companyId,
          case_id: company.case_id,
          type: 'data_review_approved',
          title: 'Data Review Approved',
          message: `Your company "${company.company_name}" Excel/data has been approved by ${reviewer.name}. Status moved to Form Generation. ${companyWithCase.case ? `Case: ${companyWithCase.case.case_title}` : ''}`,
          metadata: {
            reviewer_name: reviewer.name,
            reviewer_email: reviewer.email,
            review_type: 'data_review',
            company_name: company.company_name,
            case_title: companyWithCase.case?.case_title,
            case_id: companyWithCase.case?.case_id,
            new_status: 'form_generation'
          }
        });
      }

      return res.json({
        message: 'Company approved successfully. Status set to Form Generation.',
        company: company.toJSON(),
        review_type: 'data'
      });
    }

    await CompanyTemplate.update(
      { review_status: 'done' },
      { where: { company_id: companyId, is_selected: true } }
    );

    // All templates approved → Form Printing
    const previousStatus = company.status;
    await company.update({ status: COMPANY_WORKFLOW_STATUS.FORM_PRINTING });
    await recordCompanyStatusChange({
      companyId: company.id,
      fromStatus: previousStatus,
      toStatus: COMPANY_WORKFLOW_STATUS.FORM_PRINTING,
      changedBy: req.user?.id,
      changeSource: 'template_approve',
      note: 'All templates approved'
    });

    if (company.created_by) {
      await Notification.create({
        user_id: company.created_by,
        company_id: companyId,
        case_id: company.case_id,
        type: 'template_review_approved',
        title: 'Template Review Approved',
        message: `Your company "${company.company_name}" templates have been approved by ${reviewer.name}. Status moved to Form Printing. ${companyWithCase.case ? `Case: ${companyWithCase.case.case_title}` : ''}`,
        metadata: {
          reviewer_name: reviewer.name,
          reviewer_email: reviewer.email,
          review_type: 'template_review',
          company_name: company.company_name,
          case_title: companyWithCase.case?.case_title,
          case_id: companyWithCase.case?.case_id,
          new_status: 'form_printing'
        }
      });
    }

    res.json({
      message: 'Templates approved successfully. Status set to Form Printing.',
      company: company.toJSON(),
      review_type: 'template'
    });
  } catch (error) {
    console.error('Error approving company:', error);
    res.status(500).json({ error: 'Failed to approve company' });
  }
};

// Reject company and send back to employee (Data Reviewer)
const rejectCompanyReview = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { rejection_reason } = req.body;
    const reviewerId = req.user.id;

    // Check if user is a data reviewer or template reviewer
    const reviewer = await User.findByPk(reviewerId);
    if (!reviewer) {
      return res.status(403).json({ error: 'User not found' });
    }
    
    // Handle roles as array or string (supporting both formats)
    const userRoles = Array.isArray(reviewer.role) ? reviewer.role : (reviewer.role ? [reviewer.role] : []);
    const isDataReviewer = userRoles.includes('data_reviewer');
    const isTemplateReviewer = userRoles.includes('template_reviewer');
    
    if (!isDataReviewer && !isTemplateReviewer) {
      return res.status(403).json({ error: 'Only data reviewers and template reviewers can reject companies' });
    }

    // Check if company exists and is assigned to this reviewer
    const company = await Company.findByPk(companyId);
    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    const isAssignedDataReviewer =
      isDataReviewer && Number(company.assigned_to) === Number(reviewerId);
    const isAssignedTemplateReviewer =
      isTemplateReviewer &&
      isTemplateReviewerColumnAvailable() &&
      Number(company.template_reviewer_id) === Number(reviewerId);

    if (!isAssignedDataReviewer && !isAssignedTemplateReviewer) {
      return res.status(403).json({
        error: 'You can only reject companies assigned to you for review'
      });
    }

    // Get company with case details for notification
    const companyWithCase = await Company.findByPk(companyId, {
      include: [{
        model: Case,
        as: 'case',
        attributes: ['id', 'case_id', 'case_title', 'client_name']
      }]
    });

    // Template review rejection: keep already-approved (done) templates;
    // mark remaining selected templates as need_to_improve. Do not change
    // company.data status (usually already completed from data review).
    const companyStatus = normalizeCompanyStatus(company.status);
    const shouldRejectTemplates =
      isAssignedTemplateReviewer &&
      (isDataReviewApprovedStatus(companyStatus) || !isAssignedDataReviewer);

    if (shouldRejectTemplates) {
      const selectedForReject = await CompanyTemplate.findAll({
        where: { company_id: companyId, is_selected: true },
        attributes: ['id', 'template_name', 'review_status']
      });
      const normalizeRejectStatus = (s) => String(s || '').toLowerCase().trim();
      const pendingForReject = selectedForReject.filter((t) => {
        const status = normalizeRejectStatus(t.review_status);
        return status !== 'done' && status !== 'need_to_improve';
      });
      if (pendingForReject.length > 0) {
        return res.status(400).json({
          error: `Cannot send back: ${pendingForReject.length} template(s) still Pending Review. Review all templates first.`,
          templates_pending_review: pendingForReject.map((t) => ({
            id: t.id,
            template_name: t.template_name
          }))
        });
      }
      const needingImproveForReject = selectedForReject.filter(
        (t) => normalizeRejectStatus(t.review_status) === 'need_to_improve'
      );
      if (needingImproveForReject.length === 0) {
        return res.status(400).json({
          error:
            'Cannot send back: mark at least one template as Need to Improve before sending back for revision.'
        });
      }

      const updatePayload = {
        review_status: 'need_to_improve',
        ...(rejection_reason
          ? {
              admin_comment: rejection_reason,
              admin_remark: rejection_reason
            }
          : {})
      };

      // Keep templates already marked Done; only send the rest back
      await CompanyTemplate.update(updatePayload, {
        where: {
          company_id: companyId,
          is_selected: true,
          [Op.or]: [
            { review_status: null },
            { review_status: { [Op.ne]: 'done' } }
          ]
        }
      });

      // Template review rejected → Excel Rectification
      const previousTemplateRejectStatus = company.status;
      await company.update({ status: COMPANY_WORKFLOW_STATUS.EXCEL_RECTIFICATION });
      await recordCompanyStatusChange({
        companyId: company.id,
        fromStatus: previousTemplateRejectStatus,
        toStatus: COMPANY_WORKFLOW_STATUS.EXCEL_RECTIFICATION,
        changedBy: req.user?.id,
        changeSource: 'template_reject',
        note: 'Template review rejected'
      });

      if (company.created_by) {
        await Notification.create({
          user_id: company.created_by,
          company_id: companyId,
          case_id: company.case_id,
          type: 'template_review_rejected',
          title: 'Template Review Rejected',
          message: `Your company "${company.company_name}" templates were sent back by ${reviewer.name}. Status moved to Excel Rectification. ${rejection_reason ? `Reason: ${rejection_reason}` : ''} ${companyWithCase.case ? `Case: ${companyWithCase.case.case_title}` : ''}`,
          metadata: {
            reviewer_id: reviewerId,
            reviewer_name: reviewer.name,
            reviewer_email: reviewer.email,
            review_type: 'template_review',
            rejection_reason: rejection_reason || 'No reason provided',
            company_name: company.company_name,
            case_title: companyWithCase.case?.case_title,
            case_id: companyWithCase.case?.case_id,
            new_status: 'excel_rectification'
          }
        });
      }

      return res.json({
        message: 'Templates rejected. Status set to Excel Rectification.',
        company: company.toJSON(),
        review_type: 'template'
      });
    }

    // Data review rejection: Excel Rectification so employee can fix data
    const previousDataRejectStatus = company.status;
    await company.update({
      status: COMPANY_WORKFLOW_STATUS.EXCEL_RECTIFICATION,
      assigned_to: company.created_by
    });
    await recordCompanyStatusChange({
      companyId: company.id,
      fromStatus: previousDataRejectStatus,
      toStatus: COMPANY_WORKFLOW_STATUS.EXCEL_RECTIFICATION,
      changedBy: req.user?.id,
      changeSource: 'data_reject',
      note: 'Data review rejected'
    });

    if (company.created_by) {
      await Notification.create({
        user_id: company.created_by,
        company_id: companyId,
        case_id: company.case_id,
        type: 'data_review_rejected',
        title: 'Data Review Rejected',
        message: `Your company "${company.company_name}" Excel/data was rejected by ${reviewer.name}. Status moved to Excel Rectification. ${rejection_reason ? `Reason: ${rejection_reason}` : ''} ${companyWithCase.case ? `Case: ${companyWithCase.case.case_title}` : ''}`,
        metadata: {
          reviewer_id: reviewerId,
          reviewer_name: reviewer.name,
          reviewer_email: reviewer.email,
          review_type: 'data_review',
          rejection_reason: rejection_reason || 'No reason provided',
          company_name: company.company_name,
          case_title: companyWithCase.case?.case_title,
          case_id: companyWithCase.case?.case_id,
          new_status: 'excel_rectification'
        }
      });
    }

    res.json({
      message: 'Company rejected. Status set to Excel Rectification.',
      company: company.toJSON(),
      review_type: 'data'
    });
  } catch (error) {
    console.error('Error rejecting company:', error);
    res.status(500).json({ error: 'Failed to reject company' });
  }
};

// Remove joint holder fields
const removeJointHolder = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { jointHolderNumber } = req.body;

    // Check if company exists
    const company = await Company.findByPk(companyId);
    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    // Validate joint holder number
    if (jointHolderNumber < 4) {
      return res.status(400).json({ 
        error: 'Cannot remove C1, C2, C3 (basic claimant and joint holders)' 
      });
    }

    const cnSuffix = `C${jointHolderNumber}`;

    // Find all fields for this joint holder
    const fields = await CaseField.findAll({
      where: {
        field_key: {
          [require('sequelize').Op.like]: `%${cnSuffix}`
        }
      }
    });

    // Delete company values for this joint holder
    const deletedValues = await CompanyValue.destroy({
      where: {
        company_id: companyId,
        field_key: {
          [require('sequelize').Op.like]: `%${cnSuffix}`
        }
      }
    });

    res.json({
      message: `Joint Holder ${jointHolderNumber} removed successfully`,
      deletedValues,
      affectedFields: fields.map(f => f.field_key)
    });

  } catch (error) {
    console.error('Error removing joint holder:', error);
    res.status(500).json({ error: 'Failed to remove joint holder' });
  }
};

// Duplicate a company with all its values
const duplicateCompany = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { company_name, assigned_to } = req.body;
    const created_by = req.user.id;

    // Check if original company exists
    const originalCompany = await Company.findByPk(companyId);
    if (!originalCompany) {
      return res.status(404).json({ error: 'Company not found' });
    }

    // Validate company name
    if (!company_name || company_name.trim() === '') {
      return res.status(400).json({ error: 'Company name is required' });
    }

    // Create the new company
    const newCompany = await Company.create({
      case_id: originalCompany.case_id,
      company_name: company_name.trim(),
      created_by,
      assigned_to: assigned_to ? parseInt(assigned_to) : originalCompany.assigned_to,
      status: COMPANY_WORKFLOW_STATUS.EXCEL_PREPARATION // Start duplicates at Excel Preparation
    });

    await recordCompanyStatusChange({
      companyId: newCompany.id,
      fromStatus: null,
      toStatus: COMPANY_WORKFLOW_STATUS.EXCEL_PREPARATION,
      changedBy: created_by,
      changeSource: 'duplicate',
      note: `Duplicated from company #${companyId} — started at Excel Preparation`
    });

    // Get all company values from the original company
    const originalValues = await CompanyValue.findAll({
      where: { company_id: companyId }
    });

    // Copy all company values to the new company
    const newValues = [];
    for (const originalValue of originalValues) {
      const newValue = await CompanyValue.create({
        company_id: newCompany.id,
        field_key: originalValue.field_key,
        field_value: originalValue.field_value, // Copy the value
        last_updated_by: created_by
        // Note: We don't copy reviewer_comment as it's specific to the original review
      });
      newValues.push(newValue);
    }

    // Fetch the created company with user details
    const createdCompany = await Company.findByPk(newCompany.id, {
      include: [
        {
          model: User,
          as: 'assignedUser',
          attributes: ['id', 'name', 'email']
        }
      ]
    });

    res.status(201).json({
      message: 'Company duplicated successfully',
      company: createdCompany,
      valuesCopied: newValues.length
    });
  } catch (error) {
    console.error('Error duplicating company:', error);
    res.status(500).json({ error: 'Failed to duplicate company' });
  }
};

// Assign company for data review using round-robin among eligible reviewers
const assignForDataReview = async (req, res) => {
  try {
    const { companyId } = req.params;

    const company = await Company.findByPk(companyId, {
      include: [
        {
          model: Case,
          as: 'case',
          attributes: ['id', 'case_id', 'case_title', 'client_name']
        }
      ]
    });

    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    if (isExcelDataReviewStatus(company.status)) {
      return res.status(400).json({ error: 'Company is already under Excel/data review.' });
    }

    const hasData = await companyHasWorkData(companyId);
    if (!hasData) {
      return res.status(400).json({
        error:
          'Company data is required before assigning for review. Fill fields in Company Work View first.'
      });
    }

    const eligibleReviewers = await fetchEligibleDataReviewers(company, req.user?.id);
    if (!eligibleReviewers.length) {
      return res.status(400).json({
        error:
          'No eligible data reviewers available. Add a data reviewer who is not the company creator, template reviewer, or the person submitting for review.'
      });
    }

    const reviewerId = await pickRoundRobinReviewerId(eligibleReviewers);
    const reviewer = eligibleReviewers.find((r) => Number(r.id) === Number(reviewerId));

    await ensureCompanyStatusDefaults();

    const previousAssignStatus = company.status;
    await company.update({
      status: COMPANY_WORKFLOW_STATUS.EXCEL_REVIEW,
      assigned_to: reviewerId
    });
    await recordCompanyStatusChange({
      companyId: company.id,
      fromStatus: previousAssignStatus,
      toStatus: COMPANY_WORKFLOW_STATUS.EXCEL_REVIEW,
      changedBy: req.user?.id,
      changeSource: 'assign_data_review',
      note: `Assigned to data reviewer #${reviewerId}`
    });

    try {
      await Notification.create({
        user_id: reviewerId,
        company_id: Number(companyId),
        case_id: company.case_id,
        type: 'data_review_assigned',
        title: 'New Data Review Assignment',
        message: `Company "${company.company_name}" has been assigned to you for data review.${
          company.case ? ` Case: ${company.case.case_title}` : ''
        }`,
        metadata: {
          assignment_method: 'round_robin',
          company_name: company.company_name,
          assigned_by: req.user?.id ?? null,
          assigned_by_name: req.user?.name ?? null
        }
      });
    } catch (notificationError) {
      console.error('Failed to create reviewer assignment notification:', notificationError);
    }

    const updatedCompany = await Company.findByPk(companyId, {
      include: [
        {
          model: User,
          as: 'assignedUser',
          attributes: ['id', 'name', 'email']
        }
      ]
    });

    res.json({
      message: 'Company assigned for data review successfully.',
      company: updatedCompany,
      assigned_reviewer: {
        id: reviewer.id,
        name: reviewer.name,
        email: reviewer.email
      },
      assignment_method: 'round_robin'
    });
  } catch (error) {
    console.error('Error assigning company for data review:', error);
    res.status(500).json({ error: 'Failed to assign company for data review' });
  }
};

// Get reviewer tracking statistics
const getReviewerStats = async (req, res) => {
  try {
    const reviewerId = req.user.id;
    
    // Check if user is a data reviewer or template reviewer
    const reviewer = await User.findByPk(reviewerId);
    if (!reviewer) {
      return res.status(403).json({ error: 'User not found' });
    }
    
    // Handle roles as array or string (supporting both formats)
    const userRoles = Array.isArray(reviewer.role) ? reviewer.role : (reviewer.role ? [reviewer.role] : []);
    const isDataReviewer = userRoles.includes('data_reviewer');
    const isTemplateReviewer = userRoles.includes('template_reviewer');
    
    if (!isDataReviewer && !isTemplateReviewer) {
      return res.status(403).json({ error: 'Only data reviewers and template reviewers can access this endpoint' });
    }

    // Get statistics grouped by status
    const statusStats = await Company.findAll({
      where: { assigned_to: reviewerId },
      attributes: [
        'status',
        [sequelize.fn('COUNT', sequelize.col('id')), 'count']
      ],
      group: ['status'],
      raw: true
    });

    // Calculate total
    const total = await Company.count({
      where: { assigned_to: reviewerId }
    });

    // Format the response
    const stats = {
      inReview: 0,
      completed: 0,
      rejected: 0,
      pending: 0,
      inProgress: 0,
      total: total
    };

    statusStats.forEach(stat => {
      const status = stat.status;
      const count = parseInt(stat.count);
      
      if (isExcelDataReviewStatus(status)) stats.inReview += count;
      else if (isDataReviewApprovedStatus(status)) stats.completed += count;
      else if (isDataReviewRejectedStatus(status)) stats.rejected += count;
      else if (status === 'pending') stats.pending = count;
      else if (status === 'in_progress') stats.inProgress = count;
    });

    res.json({
      success: true,
      stats: stats,
      breakdown: statusStats.map(stat => ({
        status: stat.status,
        count: parseInt(stat.count)
      }))
    });
  } catch (error) {
    console.error('Error fetching reviewer stats:', error);
    res.status(500).json({ error: 'Failed to fetch reviewer statistics' });
  }
};

// Submit company for template review (separate from data review)
const submitForTemplateReview = async (req, res) => {
  try {
    const legacyTemplateReview = !isTemplateReviewerColumnAvailable();
    const { companyId } = req.params;
    const { template_reviewer_id } = req.body;

    if (!template_reviewer_id) {
      return res.status(400).json({ error: 'Template reviewer ID is required' });
    }

    const company = await Company.findByPk(companyId);
    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    // Check if template reviewer exists
    const templateReviewer = await User.findByPk(template_reviewer_id);
    if (!templateReviewer) {
      return res.status(404).json({ error: 'Template reviewer not found' });
    }

    // Check if user is a template reviewer
    const userRoles = Array.isArray(templateReviewer.role) 
      ? templateReviewer.role 
      : (templateReviewer.role ? [templateReviewer.role] : []);
    
    if (!userRoles.includes('template_reviewer') && !userRoles.includes('admin')) {
      return res.status(403).json({ error: 'Selected user is not a template reviewer' });
    }

    const reviewerId = parseInt(template_reviewer_id, 10);
    // Self-review is allowed: submitter with template_reviewer/admin rights can review own templates
    const isSelfReview = Number(req.user?.id) === reviewerId;

    if (!isSelfReview && Number(company.created_by) === reviewerId) {
      return res.status(400).json({
        error: 'The employee who created this company cannot be assigned as its template reviewer.'
      });
    }

    if (
      !isSelfReview &&
      !legacyTemplateReview &&
      company.assigned_to != null &&
      Number(company.assigned_to) === reviewerId
    ) {
      return res.status(400).json({
        error:
          'Template reviewer must be different from the data reviewer for this company. Choose another template reviewer.'
      });
    }

    // Check if company has selected templates
    const selectedTemplates = await CompanyTemplate.findAll({
      where: {
        company_id: companyId,
        is_selected: true
      }
    });

    if (selectedTemplates.length === 0) {
      return res.status(400).json({ error: 'No templates selected for this company. Please select templates before submitting for review.' });
    }

    // IMPORTANT: Don't overwrite assigned_to if company is already in Excel/data review
    // Only update assigned_to if company is not currently in data review (legacy schema only)
    const isInDataReview =
      isExcelDataReviewStatus(company.status) && company.assigned_to !== null;
    
    if (legacyTemplateReview && isInDataReview) {
      return res.status(409).json({
        error:
          'This company is already in Excel/data review. Parallel template review needs the template_reviewer_id database column — ask an admin to run the RDS migration.'
      });
    }

    const updateData = {};
    const previousSubmitStatus = company.status;

    if (legacyTemplateReview) {
      // Legacy: template reviewer tracked via assigned_to when data review is not active
      updateData.assigned_to = reviewerId;
      if (!isExcelDataReviewStatus(company.status)) {
        updateData.status = COMPANY_WORKFLOW_STATUS.DIGITAL_FORMS_REVIEW;
      }
    } else {
      // Modern: template review uses template_reviewer_id + Digital Forms Review status
      updateData.template_reviewer_id = reviewerId;
      updateData.status = COMPANY_WORKFLOW_STATUS.DIGITAL_FORMS_REVIEW;
    }

    await company.update(updateData);

    if (updateData.status) {
      await recordCompanyStatusChange({
        companyId: company.id,
        fromStatus: previousSubmitStatus,
        toStatus: updateData.status,
        changedBy: req.user?.id,
        changeSource: 'template_submit',
        note: `Submitted for template review to reviewer #${reviewerId}`
      });
    }

    // Mark all selected templates as pending template review
    await CompanyTemplate.update(
      { 
        review_status: 'pending',
        // Store template reviewer ID in selected_by field if not already set
        // This helps track which template reviewer should review these templates
      },
      {
        where: {
          company_id: companyId,
          is_selected: true
        }
      }
    );

    // Fetch updated company with user details
    const updatedCompany = await Company.findByPk(companyId, {
      include: [
        {
          model: User,
          as: 'assignedUser',
          attributes: ['id', 'name', 'email']
        },
        getTemplateReviewerInclude(User)
      ].filter(Boolean)
    });

    const companyPayload = updatedCompany
      ? updatedCompany.toJSON()
      : company.toJSON();

    if (legacyTemplateReview) {
      companyPayload.template_reviewer_id = reviewerId;
      companyPayload.templateReviewer = {
        id: templateReviewer.id,
        name: templateReviewer.name,
        email: templateReviewer.email
      };
    }

    res.json({
      message: isInDataReview && !legacyTemplateReview
        ? 'Company submitted for template review. Data review is already in progress and will continue separately.'
        : 'Company submitted for template review successfully',
      company: companyPayload,
      isInDataReview: isInDataReview,
      templateReviewer: updatedCompany?.templateReviewer || templateReviewer,
      legacyTemplateReview
    });
  } catch (error) {
    console.error('Error submitting company for template review:', error);
    res.status(500).json({ error: 'Failed to submit company for template review' });
  }
};

/**
 * Super Admin / Admin: reassign Excel (data) reviewer and/or template reviewer on a company.
 * Body: { excel_reviewer_id?: number|null, template_reviewer_id?: number|null }
 */
const reassignCompanyReviewers = async (req, res) => {
  try {
    const roles = Array.isArray(req.user?.role) ? req.user.role : [req.user?.role].filter(Boolean);
    const isAdmin = roles.includes('admin');
    const isSuperAdmin = roles.includes('super_admin');
    if (!isAdmin && !isSuperAdmin) {
      return res.status(403).json({ error: 'Only Super Admin or Admin can reassign reviewers.' });
    }

    const { companyId } = req.params;
    const { excel_reviewer_id, template_reviewer_id } = req.body;
    const hasTemplateColumn = isTemplateReviewerColumnAvailable();

    if (excel_reviewer_id === undefined && template_reviewer_id === undefined) {
      return res.status(400).json({
        error: 'Provide excel_reviewer_id and/or template_reviewer_id to reassign.'
      });
    }

    // Legacy prod DBs store both reviewers on assigned_to. Changing both in one
    // request would overwrite each other.
    if (
      !hasTemplateColumn &&
      excel_reviewer_id !== undefined &&
      template_reviewer_id !== undefined
    ) {
      return res.status(409).json({
        error:
          'This database cannot store Excel and template reviewers separately. Reassign one reviewer at a time.'
      });
    }

    const company = await Company.findByPk(companyId, {
      include: [
        { model: Case, as: 'case', attributes: ['id', 'case_id', 'case_title'] },
        { model: User, as: 'assignedUser', attributes: ['id', 'name', 'email'] },
        getTemplateReviewerInclude(User)
      ].filter(Boolean)
    });

    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    const updateData = {};
    const notifications = [];
    const actorLabel = isSuperAdmin ? 'Super Admin' : 'Admin';
    const actor = await User.findByPk(req.user.id, { attributes: ['id', 'name', 'email'] });
    const actorName = actor?.name || actorLabel;

    const userHasRole = (user, roleName) => {
      const r = Array.isArray(user.role) ? user.role : [user.role].filter(Boolean);
      return r.includes(roleName) || r.includes('admin');
    };

    if (excel_reviewer_id !== undefined) {
      const newId =
        excel_reviewer_id === null || excel_reviewer_id === ''
          ? null
          : parseInt(excel_reviewer_id, 10);

      if (newId != null && Number.isNaN(newId)) {
        return res.status(400).json({ error: 'Invalid excel_reviewer_id' });
      }

      if (newId != null) {
        const reviewer = await User.findByPk(newId);
        if (!reviewer) {
          return res.status(404).json({ error: 'Excel / data reviewer not found' });
        }
        if (!userHasRole(reviewer, 'data_reviewer')) {
          return res.status(400).json({
            error: 'Selected user must have the data_reviewer (Excel reviewer) role.'
          });
        }
      }

      const previousId = company.assigned_to != null ? Number(company.assigned_to) : null;
      if (newId !== previousId) {
        updateData.assigned_to = newId;

        if (previousId && previousId !== newId) {
          notifications.push({
            user_id: previousId,
            title: 'Excel review reassigned',
            message: `Company "${company.company_name}" Excel/data review was reassigned to another reviewer by ${actorLabel} (${actorName}). It is no longer in your queue.`,
            meta: {
              kind: 'excel_reviewer',
              previous_reviewer_id: previousId,
              new_reviewer_id: newId
            }
          });
        }
        if (newId) {
          notifications.push({
            user_id: newId,
            title: 'Excel review assigned to you',
            message: `Company "${company.company_name}" was assigned to you for Excel/data review by ${actorLabel} (${actorName}).`,
            meta: {
              kind: 'excel_reviewer',
              previous_reviewer_id: previousId,
              new_reviewer_id: newId
            }
          });
        }
      }
    }

    if (template_reviewer_id !== undefined) {
      const newId =
        template_reviewer_id === null || template_reviewer_id === ''
          ? null
          : parseInt(template_reviewer_id, 10);

      if (newId != null && Number.isNaN(newId)) {
        return res.status(400).json({ error: 'Invalid template_reviewer_id' });
      }

      if (newId != null) {
        const reviewer = await User.findByPk(newId);
        if (!reviewer) {
          return res.status(404).json({ error: 'Template reviewer not found' });
        }
        if (!userHasRole(reviewer, 'template_reviewer')) {
          return res.status(400).json({
            error: 'Selected user must have the template_reviewer role.'
          });
        }
      }

      const previousId = getEffectiveTemplateReviewerId(company);
      if (newId !== previousId) {
        if (hasTemplateColumn) {
          updateData.template_reviewer_id = newId;
        } else {
          // Prod RDS often cannot ALTER companies, so template review still
          // lives on assigned_to (same as submit-for-template-review).
          const isInDataReview =
            isExcelDataReviewStatus(company.status) && company.assigned_to != null;
          if (isInDataReview) {
            return res.status(409).json({
              error:
                'This company is already in Excel/data review. Parallel template review needs the template_reviewer_id database column — ask an admin to run the RDS migration.'
            });
          }
          updateData.assigned_to = newId;
          if (!isDigitalFormsReviewStatus(company.status)) {
            updateData.status = COMPANY_WORKFLOW_STATUS.DIGITAL_FORMS_REVIEW;
          }
        }

        if (previousId && previousId !== newId) {
          notifications.push({
            user_id: previousId,
            title: 'Template review reassigned',
            message: `Company "${company.company_name}" template review was reassigned to another reviewer by ${actorLabel} (${actorName}). It is no longer in your queue.`,
            meta: {
              kind: 'template_reviewer',
              previous_reviewer_id: previousId,
              new_reviewer_id: newId
            }
          });
        }
        if (newId) {
          notifications.push({
            user_id: newId,
            title: 'Template review assigned to you',
            message: `Company "${company.company_name}" was assigned to you for template review by ${actorLabel} (${actorName}).`,
            meta: {
              kind: 'template_reviewer',
              previous_reviewer_id: previousId,
              new_reviewer_id: newId
            }
          });
        }
      }
    }

    if (hasTemplateColumn) {
      const nextExcel =
        updateData.assigned_to !== undefined ? updateData.assigned_to : company.assigned_to;
      const nextTemplate =
        updateData.template_reviewer_id !== undefined
          ? updateData.template_reviewer_id
          : getEffectiveTemplateReviewerId(company);
      if (
        nextExcel != null &&
        nextTemplate != null &&
        Number(nextExcel) === Number(nextTemplate)
      ) {
        return res.status(400).json({
          error: 'Excel reviewer and template reviewer must be different users.'
        });
      }
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ error: 'No reviewer changes to apply.' });
    }

    const previousStatus = company.status;
    await company.update(updateData);

    if (updateData.status && updateData.status !== previousStatus) {
      try {
        await recordCompanyStatusChange({
          companyId: company.id,
          fromStatus: previousStatus,
          toStatus: updateData.status,
          changedBy: req.user?.id,
          changeSource: 'reviewer_reassign',
          note: 'Status updated while reassigning template reviewer'
        });
      } catch (statusErr) {
        console.warn('Reviewer reassignment status history skipped:', statusErr.message);
      }
    }

    for (const n of notifications) {
      try {
        await Notification.create({
          user_id: n.user_id,
          company_id: company.id,
          case_id: company.case_id,
          type: 'case_reassigned',
          title: n.title,
          message: n.message,
          metadata: {
            ...n.meta,
            company_name: company.company_name,
            reassigned_by: req.user.id,
            reassigned_by_name: actorName,
            reassigned_by_role: isSuperAdmin ? 'super_admin' : 'admin'
          }
        });
      } catch (notifyErr) {
        console.warn('Reviewer reassignment notification skipped:', notifyErr.message);
      }
    }

    const updatedCompany = await Company.findByPk(companyId, {
      include: [
        { model: Case, as: 'case', attributes: ['id', 'case_id', 'case_title'] },
        { model: User, as: 'assignedUser', attributes: ['id', 'name', 'email'] },
        { model: User, as: 'createdByUser', attributes: ['id', 'name', 'email'] },
        getTemplateReviewerInclude(User)
      ].filter(Boolean)
    });

    res.json({
      message: 'Reviewers updated successfully',
      company: enrichCompanyTemplateReviewer(updatedCompany)
    });
  } catch (error) {
    console.error('Error reassigning company reviewers:', error);
    res.status(500).json({ error: 'Failed to reassign reviewers' });
  }
};

const getCompanyNotes = async (req, res) => {
  try {
    const { companyId } = req.params;

    const company = await Company.findByPk(companyId);
    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    const notes = await CompanyNote.findAll({
      where: { company_id: companyId },
      include: [
        {
          model: User,
          as: 'user',
          attributes: ['id', 'name', 'email']
        }
      ],
      order: [['createdAt', 'DESC']]
    });

    res.json({ notes });
  } catch (error) {
    console.error('Error fetching company notes:', error);
    const missingTable =
      error?.original?.code === '42P01' ||
      /relation .*company_notes.* does not exist/i.test(String(error?.message || ''));
    res.status(500).json({
      error: 'Failed to fetch company notes',
      ...(missingTable
        ? {
            details:
              'company_notes table is missing on this database. Deploy latest backend or run migrate-add-company-notes-table.js'
          }
        : process.env.NODE_ENV !== 'production'
          ? { details: error.message }
          : {})
    });
  }
};

const addCompanyNote = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { note } = req.body;
    const userId = req.user.id;

    if (!note || !String(note).trim()) {
      return res.status(400).json({ error: 'Note is required' });
    }

    const company = await Company.findByPk(companyId);
    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    const created = await CompanyNote.create({
      company_id: companyId,
      user_id: userId,
      note: String(note).trim()
    });

    const createdWithUser = await CompanyNote.findByPk(created.id, {
      include: [
        {
          model: User,
          as: 'user',
          attributes: ['id', 'name', 'email']
        }
      ]
    });

    res.status(201).json({
      message: 'Note added successfully',
      note: createdWithUser
    });
  } catch (error) {
    console.error('Error adding company note:', error);
    const missingTable =
      error?.original?.code === '42P01' ||
      /relation .*company_notes.* does not exist/i.test(String(error?.message || ''));
    res.status(500).json({
      error: 'Failed to add company note',
      ...(missingTable
        ? {
            details:
              'company_notes table is missing on this database. Deploy latest backend or run migrate-add-company-notes-table.js'
          }
        : process.env.NODE_ENV !== 'production'
          ? { details: error.message }
          : {})
    });
  }
};

/**
 * Status history for a company — how many statuses passed from Excel Preparation.
 */
const getCompanyStatusHistory = async (req, res) => {
  try {
    const { companyId } = req.params;

    const company = await Company.findByPk(companyId, {
      attributes: ['id', 'company_name', 'status', 'case_id']
    });
    if (!company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    let history = await CompanyStatusHistory.findAll({
      where: { company_id: companyId },
      include: [
        {
          model: User,
          as: 'changedByUser',
          attributes: ['id', 'name', 'email'],
          required: false
        }
      ],
      order: [['createdAt', 'ASC'], ['id', 'ASC']]
    });

    // Seed a baseline row for older companies that predate history logging
    if (history.length === 0 && company.status) {
      const seeded = await recordCompanyStatusChange({
        companyId: company.id,
        fromStatus: null,
        toStatus: company.status,
        changedBy: req.user?.id || null,
        changeSource: 'backfill',
        note: 'Baseline status recorded when history was first viewed'
      });
      if (seeded) {
        history = await CompanyStatusHistory.findAll({
          where: { company_id: companyId },
          include: [
            {
              model: User,
              as: 'changedByUser',
              attributes: ['id', 'name', 'email'],
              required: false
            }
          ],
          order: [['createdAt', 'ASC'], ['id', 'ASC']]
        });
      }
    }

    const normalize = (s) => String(s || '').trim().toLowerCase();
    const excelPrep = COMPANY_WORKFLOW_STATUS.EXCEL_PREPARATION;

    // Index of first Excel Preparation entry (create / start / return)
    let excelPrepStartIndex = history.findIndex(
      (h) => normalize(h.to_status) === excelPrep || normalize(h.from_status) === excelPrep
    );
    if (excelPrepStartIndex < 0) excelPrepStartIndex = 0;

    const fromExcelPrep = history.slice(excelPrepStartIndex);
    // Status passes = transitions after the starting Excel Preparation row
    const statusPasses = fromExcelPrep.filter((h) => {
      const from = normalize(h.from_status);
      const to = normalize(h.to_status);
      return from && from !== to;
    });

    // Times workflow left Excel Preparation
    const leftExcelPreparationCount = history.filter(
      (h) => normalize(h.from_status) === excelPrep && normalize(h.to_status) !== excelPrep
    ).length;

    res.json({
      company: {
        id: company.id,
        company_name: company.company_name,
        status: company.status,
        case_id: company.case_id
      },
      history,
      summary: {
        total_changes: history.length,
        status_passes_from_excel_preparation: statusPasses.length,
        left_excel_preparation_count: leftExcelPreparationCount,
        current_status: company.status
      }
    });
  } catch (error) {
    console.error('Error fetching company status history:', error);
    res.status(500).json({ error: 'Failed to fetch company status history' });
  }
};

module.exports = {
  getAllCompanies,
  getCompaniesByCase,
  createCompany,
  getCompanyDetails,
  getCompanyValues,
  updateCompanyValues,
  updateCompanyStatus,
  deleteCompany,
  addJointHolder,
  removeJointHolder,
  updateReviewerComment,
  updateOwnerCommentReply,
  approveCompanyReview,
  rejectCompanyReview,
  duplicateCompany,
  getReviewerStats,
  submitForTemplateReview,
  assignForDataReview,
  reassignCompanyReviewers,
  getCompanyNotes,
  addCompanyNote,
  getCompanyStatusHistory
};

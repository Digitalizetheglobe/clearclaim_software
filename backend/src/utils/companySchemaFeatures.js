const { ensureCompanySchema } = require('./ensureCompanySchema');
const {
  ensureCompanyNotesSchema,
  ensureCompanyStatusHistorySchema
} = require('./ensureCompanyNotesSchema');

let templateReviewerColumnAvailable = false;
let statusDeadlineDaysColumnAvailable = false;
let ownerReplyColumnAvailable = false;

async function columnExists(sequelize, table, column) {
  const [rows] = await sequelize.query(
    `
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = :table
      AND column_name = :column
    LIMIT 1
    `,
    { replacements: { table, column } }
  );
  return rows.length > 0;
}

async function ensureCompanyStatusSchema(sequelize) {
  try {
    await sequelize.query(`
      ALTER TABLE company_statuses
      ADD COLUMN IF NOT EXISTS deadline_days INTEGER NOT NULL DEFAULT 0
    `);
  } catch (error) {
    const message = error?.message || '';
    if (message.includes('must be owner')) {
      console.warn(
        'Cannot auto-add company_statuses.deadline_days (DB user lacks ownership). ' +
        'Run ALTER TABLE as the RDS master user, or use AWS RDS Query Editor.'
      );
    } else {
      console.warn('Company status schema migration skipped:', message);
    }
  }
}

async function ensureCompanyValueOwnerReplySchema(sequelize) {
  try {
    await sequelize.query(`
      ALTER TABLE company_values
      ADD COLUMN IF NOT EXISTS owner_reply TEXT NULL
    `);
  } catch (error) {
    const message = error?.message || '';
    if (message.includes('must be owner')) {
      console.warn(
        'Cannot auto-add company_values.owner_reply (DB user lacks ownership). ' +
        'Run: ALTER TABLE company_values ADD COLUMN IF NOT EXISTS owner_reply TEXT NULL; as the RDS master user.'
      );
    } else {
      console.warn('Company values owner_reply schema migration skipped:', message);
    }
  }
}

async function initializeCompanySchemaFeatures(sequelize, models) {
  const Company = models?.Company;
  const CompanyStatus = models?.CompanyStatus;
  const CompanyValue = models?.CompanyValue;

  try {
    await ensureCompanySchema(sequelize);
  } catch (error) {
    const message = error?.message || '';
    if (message.includes('must be owner')) {
      console.warn(
        'Cannot auto-add companies.template_reviewer_id (DB user lacks ownership). ' +
        'Run ALTER TABLE as the RDS master user, or use AWS RDS Query Editor.'
      );
    } else {
      console.warn('Company schema migration skipped:', message);
    }
  }

  await ensureCompanyStatusSchema(sequelize);
  await ensureCompanyValueOwnerReplySchema(sequelize);

  try {
    await ensureCompanyNotesSchema(sequelize);
    console.log('Company notes schema verified (company_notes)');
  } catch (error) {
    const message = error?.message || '';
    if (message.includes('must be owner')) {
      console.warn(
        'Cannot auto-create company_notes (DB user lacks ownership). ' +
          'Run migrate-add-company-notes-table.js as the RDS master user.'
      );
    } else {
      console.warn('Company notes schema migration skipped:', message);
    }
  }

  try {
    await ensureCompanyStatusHistorySchema(sequelize);
    console.log('Company status history schema verified (company_status_history)');
  } catch (error) {
    const message = error?.message || '';
    if (message.includes('must be owner')) {
      console.warn(
        'Cannot auto-create company_status_history (DB user lacks ownership). ' +
          'Run migrate-add-company-notes-table.js as the RDS master user.'
      );
    } else {
      console.warn('Company status history schema migration skipped:', message);
    }
  }

  templateReviewerColumnAvailable = await columnExists(sequelize, 'companies', 'template_reviewer_id');
  statusDeadlineDaysColumnAvailable = await columnExists(
    sequelize,
    'company_statuses',
    'deadline_days'
  );
  ownerReplyColumnAvailable = await columnExists(
    sequelize,
    'company_values',
    'owner_reply'
  );

  if (!templateReviewerColumnAvailable && Company) {
    if (Company.rawAttributes?.template_reviewer_id) {
      Company.removeAttribute('template_reviewer_id');
    }
    console.warn(
      'companies.template_reviewer_id is missing — company list/API works, ' +
      'but template reviewer assignment is disabled until the column is added.'
    );
  } else if (templateReviewerColumnAvailable) {
    console.log('Company schema verified (template_reviewer_id)');
  }

  if (!statusDeadlineDaysColumnAvailable && CompanyStatus) {
    delete CompanyStatus.rawAttributes.deadline_days;
    console.warn(
      'company_statuses.deadline_days is missing — status APIs work with defaults, ' +
      'but SLA deadlines use built-in values until the column is added.'
    );
  } else if (statusDeadlineDaysColumnAvailable) {
    console.log('Company status schema verified (deadline_days)');
  }

  if (!ownerReplyColumnAvailable && CompanyValue) {
    if (CompanyValue.rawAttributes?.owner_reply) {
      CompanyValue.removeAttribute('owner_reply');
    }
    console.warn(
      'company_values.owner_reply is missing — company values API works, ' +
      'but case owner comment replies are disabled until the column is added.'
    );
  } else if (ownerReplyColumnAvailable) {
    console.log('Company values schema verified (owner_reply)');
  }

  return {
    templateReviewerColumnAvailable,
    statusDeadlineDaysColumnAvailable,
    ownerReplyColumnAvailable
  };
}

function isTemplateReviewerColumnAvailable() {
  return templateReviewerColumnAvailable;
}

function isStatusDeadlineDaysColumnAvailable() {
  return statusDeadlineDaysColumnAvailable;
}

function isOwnerReplyColumnAvailable() {
  return ownerReplyColumnAvailable;
}

function getTemplateReviewerInclude(User) {
  if (!templateReviewerColumnAvailable) return null;
  return {
    model: User,
    as: 'templateReviewer',
    attributes: ['id', 'name', 'email']
  };
}

function getCompanyListAttributes(attributes) {
  if (!Array.isArray(attributes)) return attributes;
  if (templateReviewerColumnAvailable) return attributes;
  return attributes.filter((attr) => attr !== 'template_reviewer_id');
}

module.exports = {
  initializeCompanySchemaFeatures,
  isTemplateReviewerColumnAvailable,
  isStatusDeadlineDaysColumnAvailable,
  isOwnerReplyColumnAvailable,
  getTemplateReviewerInclude,
  getCompanyListAttributes
};

/**
 * Updated Lead Controller — accepts both the rich multi-step format (legacy)
 * and the simple wizard format submitted by the Contact wizard.
 */
import Lead from '../models/Lead.js';
import { ErrorResponse } from '../middleware/errorMiddleware.js';
import { uploadFile } from '../services/storageService.js';
import sendEmail from '../services/mailService.js';
import { leadConfirmationHTML, adminNotificationHTML } from '../emails/templates.js';
import { appendToGoogleSheet } from '../services/googleSheetsService.js';

/**
 * @desc    Submit a new enquiry (multi-step wizard OR legacy format)
 * @route   POST /api/leads
 * @access  Public
 */
export const createLead = async (req, res, next) => {
  try {
    // Support both JSON body directly and multipart body.data string
    let leadData = req.body;
    if (typeof req.body.data === 'string') {
      leadData = JSON.parse(req.body.data || '{}');
    }

    const {
      name, email, phone,
      // Simple wizard fields
      projectType, budget, message, location, area, timeline,
      // Legacy nested fields
      serviceType, propertyDetails, projectDetails, materialDetails,
    } = leadData;

    if (!name && !phone && !email) {
      return next(new ErrorResponse('Name and contact details are required', 400));
    }

    const effectiveName = name ? name.trim() : 'Valued Client';
    const effectivePhone = phone ? phone.trim() : 'Not provided';
    const effectiveEmail = email && email.trim() ? email.trim() : (effectivePhone !== 'Not provided' ? `${effectivePhone.replace(/\D/g, '')}@leads.theespacio.com` : 'client@theespacio.com');

    // ── Normalise to database schema ──────────────────────────────────
    const normalised = {
      name: effectiveName,
      email: effectiveEmail,
      phone: effectivePhone,
      serviceType: serviceType || projectType || 'interior_design',
      propertyDetails: propertyDetails || {
        location: location || '',
        size: area || '',
      },
      projectDetails: projectDetails || {
        timeline: timeline || '',
        budget: budget || '',
        notes: message || '',
      },
      materialDetails: materialDetails || undefined,
      status: 'new',
      softDelete: false,
    };

    // Handle file attachments if present
    const attachments = [];
    if (req.files && req.files.length > 0) {
      for (const file of req.files) {
        const fileUrl = await uploadFile(file);
        attachments.push(fileUrl);
      }
    }
    if (attachments.length > 0) {
      normalised.projectDetails.attachments = attachments;
    }

    const isMaterialsFlag = Boolean(
      req.body.isMaterials ||
      req.body.isMaterial ||
      req.body.googleSheetData?.isMaterials ||
      req.body.googleSheetData?.isMaterial ||
      projectType === 'Materials' ||
      projectType === 'Catalogue Request' ||
      req.body.isCatalogue ||
      req.body.catalogueMaterial ||
      (serviceType && typeof serviceType === 'string' && serviceType.toLowerCase().includes('material')) ||
      (req.body.productCategories && Array.isArray(req.body.productCategories) && req.body.productCategories.length > 0) ||
      (req.body.materialCategories && req.body.materialCategories !== 'N/A' && req.body.materialCategories !== '-') ||
      (materialDetails && materialDetails !== '-' && materialDetails !== 'N/A' && typeof materialDetails === 'string' && !materialDetails.toLowerCase().includes('none'))
    );
    const resolvedTargetSheet = isMaterialsFlag ? 'Materials Leads' : 'Leads';
    normalised.leadId = req.body.leadId || `${isMaterialsFlag ? 'MAT-' : 'ESP-'}${Math.floor(100000 + Math.random() * 900000)}`;

    // ── 1. Persist lead in database FIRST so Sheets outages never drop leads ──
    let lead;
    let dbSaved = false;
    try {
      lead = await Lead.create(normalised);
      dbSaved = true;
    } catch (dbErr) {
      console.warn('Database lead save fallback active:', dbErr.message);
      lead = {
        ...normalised,
        _id: 'local-' + Date.now(),
        leadId: normalised.leadId,
        createdAt: new Date(),
      };
    }

    // ── 2. Build Unified Lead Payload & Sync to Google Sheets ─────────
    let sheetSynced = false;
    let sheetMethod = 'none';
    let sheetError = null;
    try {
      const rawIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || 'N/A';
      const ipAddress = typeof rawIp === 'string' ? rawIp.split(',')[0].trim() : rawIp;

      // Extract phone numbers
      let phone1 = req.body.phone1 || (effectivePhone !== 'Not provided' ? effectivePhone : '');
      let phone2 = req.body.phone2 || '';
      if (phone1.includes('/')) {
        const parts = phone1.split('/');
        phone1 = parts[0].trim();
        phone2 = parts[1].trim();
      }

      // Determine human-readable source / page type
      let leadSource = isMaterialsFlag ? 'Material Catalogue Request' : 'Website Lead';
      if (req.body.googleSheetData?.source) {
        leadSource = req.body.googleSheetData.source;
      } else if (projectType === 'Design Consultation' || projectType === 'Project Estimate' || projectType === 'Instant Project Estimate' || projectType === 'INSTANT_ESTIMATE') {
        leadSource = 'Services Page (Design Consultation)';
      } else if (projectType === 'Projects Portfolio Unlock' || req.body.isProjects) {
        leadSource = 'Projects Section (Get More Projects)';
      } else if (projectType === 'Catalogue Request' || req.body.isCatalogue) {
        leadSource = 'Material Catalogue Request';
      } else if (projectType === 'Materials') {
        leadSource = 'Contact Us (Materials Inquiry)';
      } else if (projectType === 'Free Estimate Request') {
        leadSource = 'Get More Designs / Free Estimate';
      } else if (projectType === 'Spaces Estimate Request') {
        leadSource = `Spaces Gallery (${serviceType || 'More Designs Unlock'})`;
      } else if (req.body.googleSheetData || serviceType === 'contact_form') {
        leadSource = isMaterialsFlag ? 'Contact Us (Materials Form)' : 'Contact Us Page';
      } else if (projectType) {
        leadSource = `${projectType}`;
      }

      const requirement = (req.body.googleSheetData ? req.body.googleSheetData.requirement : '')
        || (req.body.googleSheetData ? `${req.body.googleSheetData.propertyType || ''} ${req.body.googleSheetData.spaces || ''}`.trim() : '')
        || serviceType
        || projectType
        || (propertyDetails ? `${propertyDetails.propertyType || ''} ${propertyDetails.spaces || ''}`.trim() : '')
        || (isMaterialsFlag ? 'Materials Inquiry' : 'N/A');

      const stageOrTimeline = (req.body.googleSheetData ? req.body.googleSheetData.stage : '')
        || timeline
        || budget
        || (projectDetails ? `${projectDetails.stage || ''} ${projectDetails.budget || ''}`.trim() : '')
        || '-';

      const resolvedMaterialDetails = req.body.catalogueMaterial
        || (projectType === 'Catalogue Request' ? message : '')
        || req.body.materialCategories
        || (req.body.productCategories ? req.body.productCategories.join(', ') : '')
        || (req.body.materialDetails ? (typeof req.body.materialDetails === 'object' ? JSON.stringify(req.body.materialDetails) : req.body.materialDetails) : '')
        || (isMaterialsFlag ? requirement : '-');

      const quantity = req.body.quantity
        || (req.body.googleSheetData ? req.body.googleSheetData.quantity : '')
        || leadData.quantity
        || '-';

      const clientNotes = (req.body.googleSheetData ? req.body.googleSheetData.notes : '')
        || message
        || (projectDetails ? projectDetails.notes : '')
        || 'None';

      const unifiedPayload = {
        leadId: lead.leadId,
        source: leadSource,
        name: name || (req.body.googleSheetData ? req.body.googleSheetData.name : 'N/A'),
        phone1,
        phone2,
        email: email || (req.body.googleSheetData ? req.body.googleSheetData.email : 'N/A'),
        location: location || (req.body.googleSheetData ? req.body.googleSheetData.location : '') || (propertyDetails ? propertyDetails.location : '') || 'N/A',
        requirement,
        stage: stageOrTimeline,
        materialDetails: resolvedMaterialDetails,
        quantity,
        notes: clientNotes,
        ipAddress,
        isMaterials: isMaterialsFlag,
        targetSheet: resolvedTargetSheet,
        sheetName: resolvedTargetSheet
      };

      const sheetRes = await appendToGoogleSheet(unifiedPayload);
      sheetSynced = Boolean(sheetRes?.success);
      sheetMethod = sheetRes?.method || 'failed';
      sheetError = sheetRes?.error || null;

      if (sheetSynced && sheetRes?.id && sheetRes.id !== lead.leadId) {
        lead.leadId = sheetRes.id;
        if (dbSaved) {
          await Lead.findByIdAndUpdate(lead.id || lead._id, { leadId: sheetRes.id }).catch(() => {});
        }
      }
    } catch (sheetErr) {
      sheetError = sheetErr.message;
      console.warn('Google Sheets sync notice (non-fatal):', sheetErr.message);
    }

    // ── Send emails (non-blocking) ────────────────────────────────────
    (async () => {
      try {
        await sendEmail({
          email: lead.email,
          subject: `Your ESPACIO Consultation Request [Ref: ${lead.leadId}]`,
          html: leadConfirmationHTML(lead),
        });
        const alertPrefix = sheetSynced ? '' : '[SHEETS SYNC FAILED] ';
        const failureBanner = sheetSynced
          ? ''
          : `<div style="background:#FEE2E2;border:1px solid #EF4444;color:#991B1B;padding:12px 16px;margin-bottom:16px;border-radius:6px;font-family:sans-serif;font-size:13px;"><strong>Google Sheets Sync Warning:</strong> This lead could not be written to Google Sheets (${sheetError || 'unknown error'}). Please record it manually or check the webhook deployment.</div>`;
        await sendEmail({
          email: process.env.SMTP_USER || 'admin@theespacio.in',
          subject: `${alertPrefix}New Lead — ${lead.name} [${lead.serviceType}]`,
          html: failureBanner + adminNotificationHTML(lead),
        });
      } catch (mailErr) {
        console.error('SMTP Error:', mailErr.message);
      }
    })();

    res.status(201).json({
      success: true,
      message: 'Consultation request submitted successfully',
      data: {
        leadId: lead.leadId,
        name: lead.name,
        sheet: resolvedTargetSheet,
        sheetSynced,
        sheetMethod,
        ...(sheetError ? { sheetError } : {}),
        dbSaved
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * @desc    Get all leads (filter, pagination, search)
 * @route   GET /api/leads
 * @access  Private (Admin)
 */
export const getLeads = async (req, res, next) => {
  try {
    const reqQuery = { ...req.query };
    const removeFields = ['select', 'sort', 'page', 'limit', 'search'];
    removeFields.forEach((p) => delete reqQuery[p]);
    reqQuery.softDelete = false;

    if (req.query.search) {
      const searchRegex = new RegExp(req.query.search, 'i');
      reqQuery.$or = [{ name: searchRegex }, { email: searchRegex }, { leadId: searchRegex }];
    }

    let query = Lead.find(reqQuery);
    if (req.query.select) query = query.select(req.query.select.split(',').join(' '));
    query = query.sort(req.query.sort ? req.query.sort.split(',').join(' ') : '-createdAt');

    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 20;
    const total = await Lead.countDocuments({ softDelete: false });
    query = query.skip((page - 1) * limit).limit(limit);

    const leads = await query.lean();

    res.status(200).json({
      success: true,
      data: leads,
      pagination: { currentPage: page, totalPages: Math.ceil(total / limit), totalResults: total },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * @desc    Update lead status or fields
 * @route   PUT /api/leads/:id   |  PATCH /api/leads/:id/status
 * @access  Private (Admin)
 */
export const updateLead = async (req, res, next) => {
  try {
    const lead = await Lead.findByIdAndUpdate(req.params.id, req.body, { new: true, runValidators: true });
    if (!lead) return next(new ErrorResponse('Lead not found', 404));
    res.status(200).json({ success: true, data: lead });
  } catch (err) {
    next(err);
  }
};

/**
 * @desc    Soft-delete (archive) a lead
 * @route   DELETE /api/leads/:id
 * @access  Private (Admin)
 */
export const deleteLead = async (req, res, next) => {
  try {
    const lead = await Lead.findById(req.params.id);
    if (!lead) return next(new ErrorResponse('Lead not found', 404));
    lead.softDelete = true;
    await lead.save();
    res.status(200).json({ success: true, message: 'Lead archived' });
  } catch (err) {
    next(err);
  }
};

/**
 * @desc    Export leads as CSV
 * @route   GET /api/leads/export
 * @access  Private (Admin)
 */
export const exportLeads = async (req, res, next) => {
  try {
    const leads = await Lead.find({ softDelete: false }).sort('-createdAt').lean();
    let csv = 'Lead ID,Date,Name,Email,Service,Status,Location,Budget,Notes\n';
    leads.forEach((l) => {
      const date = new Date(l.createdAt).toISOString().split('T')[0];
      const loc = l.propertyDetails?.location || '';
      const budget = l.projectDetails?.budget || '';
      const notes = (l.projectDetails?.notes || '').replace(/\n/g, ' ').replace(/"/g, '""');
      csv += `"${l.leadId}","${date}","${l.name}","${l.email}","${l.serviceType}","${l.status}","${loc}","${budget}","${notes}"\n`;
    });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=espacio_leads.csv');
    res.status(200).send(csv);
  } catch (err) {
    next(err);
  }
};

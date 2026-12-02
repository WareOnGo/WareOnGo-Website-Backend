import prisma from '../models/prismaClient.js';
import { isValidPhoneNumber } from '../utils/phone.js';
import { sanitizeForJSON } from '../utils/serialize.js';
import notificationService from '../utils/notificationService.js';
import sheetsService from '../utils/sheetsService.js';
import crmService from '../utils/crmService.js';
import { parseWarehouseEnquirySource } from '../utils/warehouseEnquirySource.js';

export async function createEnquiry(req, res) {
  try {
    const body = req.body || {};
    const { name, phoneNumber, email, source, companyName } = body;

    if (!req.body) {
      return res.status(400).json({ error: 'Missing request body (expected JSON)' });
    }

    if (!prisma.enquiry) {
      console.error('Prisma client does not have `enquiry` model. Did you run `prisma generate`?');
      return res.status(500).json({ error: 'Server misconfiguration: Enquiry model not available' });
    }

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      return res.status(400).json({ error: 'Invalid or missing `name`' });
    }
    if (!isValidPhoneNumber(phoneNumber)) {
      return res.status(400).json({ error: 'Invalid or missing `phoneNumber`' });
    }
    if (email && typeof email !== 'string') {
      return res.status(400).json({ error: 'Invalid `email`' });
    }
    if (!source || typeof source !== 'string' || source.trim().length === 0) {
      return res.status(400).json({ error: 'Invalid or missing `source`' });
    }

    const warehouseEnquiry = parseWarehouseEnquirySource(source);
    if (companyName != null && typeof companyName !== 'string') {
      return res.status(400).json({ error: 'Invalid `companyName`' });
    }
    const trimmedCompanyName = companyName?.trim() || null;
    if (warehouseEnquiry && !trimmedCompanyName) {
      return res.status(400).json({ error: 'Company name is required for warehouse enquiries' });
    }

    const created = await prisma.enquiry.create({
      data: {
        name: name.trim(),
        companyName: trimmedCompanyName,
        phoneNumber: phoneNumber.trim(),
        email: email ? email.trim() : null,
        source: source.trim(),
      },
    });

    // CRM is independent of the existing email/Sheets chain and its rate limits.
    const crmContext = { gclid: body.gclid, pagePath: body.pagePath };
    setImmediate(async () => {
      try { await crmService.sendLead('enquiry', created, crmContext); }
      catch { console.error(`[crm] enquiry ${created.id} delivery failed`); }
    });

    // Send notification asynchronously - don't wait for completion or let failures affect response
    setImmediate(async () => {
      try {
        await notificationService.sendEnquiryNotification(created);
      } catch (error) {
        // Log error but don't affect the main response
        console.error(`Failed to send enquiry notification for ID ${created.id}:`, error);
      }
      try {
        await sheetsService.appendEnquiry(created);
      } catch (error) {
        console.error(`Failed to append enquiry to sheet for ID ${created.id}:`, error);
      }
    });

    res.status(201).json(sanitizeForJSON(created));
  } catch (error) {
    console.error('Error creating enquiry:', error);
    res.status(500).json({ error: 'Failed to create enquiry' });
  }
}

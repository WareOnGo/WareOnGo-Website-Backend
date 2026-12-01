import prisma from '../models/prismaClient.js';

// Listing headers are independent of long editorial overviews and their publication gate.
export async function getListingHubs(_req, res) {
  try {
    const data = await prisma.listingHub.findMany({
      where: { status: 'PUBLISHED' }, orderBy: { path: 'asc' },
      select: { path: true, kind: true, name: true, seoTitle: true, h1: true,
        metaDescription: true, contentLine: true, faqQuestion: true, faqAnswer: true,
        alternateNames: true },
    });
    res.status(200).json({ data });
  } catch (error) {
    console.error('Error fetching listing headers:', error.name);
    res.status(500).json({ error: 'Listing headers could not be loaded.' });
  }
}

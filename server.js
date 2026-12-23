import { createImageCacheRouter } from './routes/imageCacheRoutes.js';
import { createWebsiteBuildRouter } from './routes/websiteBuildRoutes.js';
import imageCacheWarehouses from './services/warehouseService.js';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import redisService from './services/redisService.js';
import prisma from './models/prismaClient.js';

// Load environment variables
dotenv.config();

// Initialize Express app
const app = express();
const PORT = process.env.PORT || 3000;

// Trust proxy for reverse proxies
app.set('trust proxy', 1);

// Initialize services
await redisService.connect();

// Middleware
app.use(cors({
  origin: process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(',') : [
    'https://wareongo.com',
    'http://localhost:8080',
    'http://localhost:3000',
    'http://localhost:5173',
    'http://localhost:4173'
  ],
  credentials: true
}));
app.use(express.json());

// Mount routes
import enquiryRoutes from './routes/enquiryRoutes.js';
import customerRequestRoutes from './routes/customerRequestRoutes.js';
import authRoutes from './routes/auth.js';
import warehouseRoutes from './routes/warehouseRoutes.js';
import cacheRoutes from './routes/cacheRoutes.js';
import healthRoutes from './routes/healthRoutes.js';
import blogRoutes from './routes/blogRoutes.js';
import legalPageRoutes from './routes/legalPageRoutes.js';
import careersRoutes from './routes/careersRoutes.js';
import careerApplicationRoutes from './routes/careerApplicationRoutes.js';
import servicePageRoutes from './routes/servicePageRoutes.js';
import adPageRoutes from './routes/adPageRoutes.js';
import micromarketRoutes from './routes/micromarketRoutes.js';
import micromarketDataRoutes from './routes/micromarketDataRoutes.js';
import { createWebpRouter } from './routes/webpRoutes.js';
import { warehouseWebpJob, webpConfigured } from './services/warehouseWebpService.js';
import locationPageRoutes from './routes/locationPageRoutes.js';
import locationDataRoutes from './routes/locationDataRoutes.js';
import { getListingHubs } from './controllers/listingHubController.js';

app.use('/health', healthRoutes);
app.use('/blogs', blogRoutes);
app.use('/legal-pages', legalPageRoutes);
app.use('/careers-page', careersRoutes);
app.use('/career-applications', careerApplicationRoutes);
app.use('/service-pages', servicePageRoutes);
app.use('/ad-pages', adPageRoutes);
// Legacy alias. The website build and any cached client still ask for /guides;
// keeping both mounted means the rename can't half-land and break a deploy.
// Safe to delete once nothing requests it — check the access logs first.
app.use('/guides', blogRoutes);
// CMS-authored editorial content for micromarket listing pages. Read only at
// build time by the website; a micromarket with no row here keeps rendering its
// plain listing grid.
app.use('/micromarket-pages', micromarketRoutes);
// Derived micromarket data — which micromarkets exist, which earn a page, and
// every figure computed from their inventory. The single source of truth for
// the website build and the CMS alike; see services/micromarketService.js.
app.use('/micromarkets', micromarketDataRoutes);
// The same pair one and two levels up: CMS-authored content for city and state
// overview pages and their derived figures. Existing listing URLs keep their
// grids; see services/locationService.js.
app.use('/location-pages', locationPageRoutes);
app.use('/locations', locationDataRoutes);
app.get('/listing-hubs', getListingHubs);
app.use('/enquiries', enquiryRoutes);
app.use('/customer-requests', customerRequestRoutes);
app.use('/api/auth', authRoutes);
app.use('/warehouses', warehouseRoutes);
app.use('/cache', cacheRoutes);
app.use('/maintenance/image-cache', createImageCacheRouter({ clearCache: () => imageCacheWarehouses.clearWarehouseCache() }));
app.use('/maintenance/webp', createWebpRouter({ job: warehouseWebpJob, configured: webpConfigured }));
if (process.env.WEBSITE_BUILD_READ_TOKEN || process.env.WEBSITE_BUILD_REFRESH_TOKEN) {
  app.use('/maintenance/website-build', createWebsiteBuildRouter({
    db: prisma, apiBase: `http://127.0.0.1:${PORT}`,
    readToken: process.env.WEBSITE_BUILD_READ_TOKEN?.trim(),
    refreshToken: process.env.WEBSITE_BUILD_REFRESH_TOKEN?.trim(),
    webhook: process.env.WEBSITE_BUILD_ALERT_WEBHOOK,
  }));
}

// Export the app for tests
export default app;

// Start the server when run directly
if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    console.log(`Server is running on http://localhost:${PORT}`);
  });

  // Graceful shutdown
  process.on('SIGINT', async () => {
    console.log('Shutting down gracefully...');
    try {
      await redisService.quit();
      await prisma.$disconnect();
      console.log('Connections closed.');
      process.exit(0);
    } catch (error) {
      console.error('Error during shutdown:', error);
      process.exit(1);
    }
  });
}

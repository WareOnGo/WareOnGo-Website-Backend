// Local benchmark only. No mutation, authentication, or maintenance routes.
import express from 'express';
import warehouseRoutes from '../../routes/warehouseRoutes.js';
import blogRoutes from '../../routes/blogRoutes.js';
import legalRoutes from '../../routes/legalPageRoutes.js';
import careersRoutes from '../../routes/careersRoutes.js';
import serviceRoutes from '../../routes/servicePageRoutes.js';
import adRoutes from '../../routes/adPageRoutes.js';
import marketPages from '../../routes/micromarketRoutes.js';
import markets from '../../routes/micromarketDataRoutes.js';
import locationPages from '../../routes/locationPageRoutes.js';
import locations from '../../routes/locationDataRoutes.js';
import { getListingHubs } from '../../controllers/listingHubController.js';
import redis from '../../services/redisService.js';
import prisma from '../../models/prismaClient.js';
import { instrument } from './telemetry.mjs';

if (process.env.BUILD_CACHE_EXPERIMENT !== '1') throw new Error('Local experiment only');
await redis.connect();
const app = express();
const metrics = instrument(app);
app.use((req, res, next) => ['GET', 'HEAD'].includes(req.method) ? next() : res.sendStatus(405));
for (const [path, router] of Object.entries({
  warehouses: warehouseRoutes, blogs: blogRoutes, guides: blogRoutes,
  'legal-pages': legalRoutes, 'careers-page': careersRoutes, 'service-pages': serviceRoutes,
  'ad-pages': adRoutes, 'micromarket-pages': marketPages, micromarkets: markets,
  'location-pages': locationPages, locations,
})) app.use(`/${path}`, router);
app.get('/listing-hubs', getListingHubs);
app.get('/__benchmark', (_req, res) => res.json(metrics));
app.get('/health', (_req, res) => res.json({ status: 'ok', experiment: true }));
const server = app.listen(3000, '0.0.0.0', () => console.log('Local read API listening on 3000'));
process.on('SIGTERM', () => server.close(async () => { await redis.quit(); await prisma.$disconnect(); process.exit(0); }));

BigInt.prototype.toJSON = function () {
  const num = Number(this);
  return Number.isSafeInteger(num) ? num : this.toString();
};


import express from 'express';
import 'dotenv/config';
import helmet from 'helmet';
import cors from 'cors';
import morgan from 'morgan';

import { handleErrors } from './middleware/auth';

import orgsRouter from './routes/orgs';
import orgsUsersRouter from './routes/orgs.users';
import spacesRouter from './routes/spaces';
import categoriesRouter from './routes/categories';
import threadsRouter from './routes/threads';
import messagesRouter from './routes/messages';
import usersRouter from './routes/users';
import LiveKitRouter from './routes/LiveKit';
import CDNRouter from './cdn/cdnRoutes';

import './websocket/ws';
import './peer-server/peer';
import authMiddleware from './middleware/authMiddleware';
import { fileManager } from './cdn/FileManager';


const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(morgan('dev'));
app.use(helmet());
app.use(cors({
  origin: process.env.FRONTEND_URL || 'http://localhost:5174',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true
}));

app.use(express.urlencoded({ extended: true }));

app.use('/cdn', authMiddleware, CDNRouter);
app.use('/api/cdn', authMiddleware, CDNRouter);

app.use(express.json()); 



// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'OK' });
});

// Auth middleware for all /api routes
app.use('/api', authMiddleware);

// Routes
app.use('/api/orgs', orgsRouter);
app.use('/api/orgs/users', orgsUsersRouter);
app.use('/api/spaces', spacesRouter);
app.use('/api/categories', categoriesRouter);
app.use('/api/threads', threadsRouter);
app.use('/api/messages', messagesRouter);
app.use('/api/users', usersRouter);
app.use('/api/livekit', LiveKitRouter);

// Error handling
app.use(handleErrors);

// Start server
app.listen(PORT, async () => {

  await fileManager.init();

  console.log(`🚀 Server running on http://localhost:${PORT}`);
});

export default app;

import express from 'express';
import dotenv from 'dotenv';
import { authMiddleware, handleErrors } from './middleware/auth';
import orgsRouter from './routes/orgs';
import spacesRouter from './routes/spaces';
import categoriesRouter from './routes/categories';
import threadsRouter from './routes/threads';
import messagesRouter from './routes/messages';
import usersRouter from './routes/users';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(express.json());

// Health check (no auth required)
app.get('/health', (req, res) => {
  res.json({ status: 'OK' });
});

// Auth middleware for all /api routes
app.use('/api', authMiddleware);

// Routes
app.use('/api/orgs', orgsRouter);
app.use('/api/spaces', spacesRouter);
app.use('/api/categories', categoriesRouter);
app.use('/api/threads', threadsRouter);
app.use('/api/messages', messagesRouter);
app.use('/api/users', usersRouter);

// Error handling
app.use(handleErrors);

// Start server
app.listen(PORT, () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`);
});

export default app;

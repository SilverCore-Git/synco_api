import { Router, Request, Response } from 'express';
import { z } from 'zod';
import authMiddleware from '../middleware/authMiddleware.js';
import { checkAgendaEnabled } from '../middleware/agendaModule.js';
import { getFeedTokenStatus, regenerateFeedToken, disableFeedToken } from '../services/agenda/feedTokenService.js';
import {
    listEvents,
    createEvent,
    getEvent,
    updateEvent,
    deleteEvent,
    updateOccurrence,
    cancelOccurrence,
    addAttendees,
    removeAttendee,
    respondToInvite,
    addReminder,
    removeReminder,
    listMyReminders
} from '../services/agendaService.js';

const router = Router();
router.use(authMiddleware);

const recurrenceRuleSchema = z.object({
    freq: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']),
    interval: z.number().int().positive(),
    until: z.string().datetime().optional(),
    count: z.number().int().positive().optional()
}).nullable();

// Couleur libre choisie par l'utilisateur pour distinguer ses événements —
// stockée telle quelle (hex #RRGGBB), jamais interprétée comme un statut.
const colorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().nullable();

const createEventSchema = z.object({
    title: z.string().min(1).max(200),
    description: z.string().max(5000).optional().nullable(),
    location: z.string().max(500).optional().nullable(),
    // Salon (texte ou vocal) où se tient l'événement — voir CalendarEvent.threadId.
    threadId: z.string().min(1).max(64).optional().nullable(),
    startAt: z.string().datetime(),
    endAt: z.string().datetime(),
    allDay: z.boolean().optional(),
    timezone: z.string().optional(),
    color: colorSchema,
    recurrenceRule: recurrenceRuleSchema.optional(),
    attendeeIds: z.array(z.string()).max(200).optional(),
    // Présent seulement quand l'appelant crée l'événement pour le compte
    // d'un tiers dont il a l'accès en modification (voir CalendarAccessGrant).
    onBehalfOfUserId: z.string().optional()
});

const updateEventSchema = z.object({
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(5000).optional().nullable(),
    location: z.string().max(500).optional().nullable(),
    threadId: z.string().min(1).max(64).optional().nullable(),
    startAt: z.string().datetime().optional(),
    endAt: z.string().datetime().optional(),
    allDay: z.boolean().optional(),
    timezone: z.string().optional(),
    color: colorSchema,
    recurrenceRule: recurrenceRuleSchema.optional(),
    attendeeIds: z.array(z.string()).max(200).optional()
});

const updateOccurrenceSchema = z.object({
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(5000).optional().nullable(),
    location: z.string().max(500).optional().nullable(),
    startAt: z.string().datetime().optional(),
    endAt: z.string().datetime().optional(),
    allDay: z.boolean().optional(),
    color: colorSchema
});

const attendeesSchema = z.object({
    userIds: z.array(z.string()).min(1).max(200)
});

const rsvpSchema = z.object({
    status: z.enum(['ACCEPTED', 'DECLINED', 'TENTATIVE'])
});

const reminderSchema = z.object({
    minutesBefore: z.number().int().positive()
});

function handleResult(res: Response, result: { ok: boolean; status?: number; error?: string; data?: any }, successStatus: number, wrap?: (data: any) => any) {
    if (!result.ok) {
        res.status(result.status!).json({ error: result.error });
        return;
    }
    res.status(successStatus).json(wrap ? wrap(result.data) : result.data);
}

// GET /:orgId/agenda/events?from=&to=&userId=
router.get('/:orgId/agenda/events', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const callerId = req.user!.sub;
        const targetUserId = (req.query.userId as string) || callerId;

        const fromRaw = req.query.from as string | undefined;
        const toRaw = req.query.to as string | undefined;
        if (!fromRaw || !toRaw) {
            res.status(400).json({ error: 'Les paramètres from et to sont requis.' });
            return;
        }
        const from = new Date(fromRaw);
        const to = new Date(toRaw);
        if (isNaN(from.getTime()) || isNaN(to.getTime())) {
            res.status(400).json({ error: 'Dates from/to invalides.' });
            return;
        }

        const result = await listEvents(callerId, orgId, targetUserId, from, to);
        handleResult(res, result, 200, (occurrences) => ({ occurrences }));
    } catch (error) {
        console.error('[GET /agenda/events]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// POST /:orgId/agenda/events
router.post('/:orgId/agenda/events', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const userId = req.user!.sub;
        const parsed = createEventSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid data' });
            return;
        }

        const { onBehalfOfUserId, ...input } = parsed.data;
        const result = await createEvent(userId, orgId, input, onBehalfOfUserId);
        handleResult(res, result, 201, (event) => ({ event }));
    } catch (error) {
        console.error('[POST /agenda/events]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// GET /:orgId/agenda/reminders/me
router.get('/:orgId/agenda/reminders/me', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const userId = req.user!.sub;
        const result = await listMyReminders(userId, orgId);
        handleResult(res, result, 200, (reminders) => ({ reminders }));
    } catch (error) {
        console.error('[GET /agenda/reminders/me]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// GET /:orgId/agenda/events/:eventId
router.get('/:orgId/agenda/events/:eventId', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const eventId = String(req.params.eventId);
        const userId = req.user!.sub;
        const result = await getEvent(userId, orgId, eventId);
        handleResult(res, result, 200, (event) => ({ event }));
    } catch (error) {
        console.error('[GET /agenda/events/:eventId]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// PATCH /:orgId/agenda/events/:eventId
router.patch('/:orgId/agenda/events/:eventId', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const eventId = String(req.params.eventId);
        const userId = req.user!.sub;
        const parsed = updateEventSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid data' });
            return;
        }

        const result = await updateEvent(userId, orgId, eventId, parsed.data);
        handleResult(res, result, 200, (event) => ({ event }));
    } catch (error) {
        console.error('[PATCH /agenda/events/:eventId]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// DELETE /:orgId/agenda/events/:eventId
router.delete('/:orgId/agenda/events/:eventId', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const eventId = String(req.params.eventId);
        const userId = req.user!.sub;
        const result = await deleteEvent(userId, orgId, eventId);
        handleResult(res, result, 200, ({ eventId }) => ({ success: true, eventId }));
    } catch (error) {
        console.error('[DELETE /agenda/events/:eventId]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// PATCH /:orgId/agenda/events/:eventId/occurrences/:occurrenceStartAt
router.patch('/:orgId/agenda/events/:eventId/occurrences/:occurrenceStartAt', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const eventId = String(req.params.eventId);
        const userId = req.user!.sub;

        const occurrenceStartAt = new Date(decodeURIComponent(String(req.params.occurrenceStartAt)));
        if (isNaN(occurrenceStartAt.getTime())) {
            res.status(400).json({ error: 'occurrenceStartAt invalide.' });
            return;
        }

        const parsed = updateOccurrenceSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid data' });
            return;
        }

        const result = await updateOccurrence(userId, orgId, eventId, occurrenceStartAt, parsed.data);
        handleResult(res, result, 200, (event) => ({ event }));
    } catch (error) {
        console.error('[PATCH /agenda/events/:eventId/occurrences/:occurrenceStartAt]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// DELETE /:orgId/agenda/events/:eventId/occurrences/:occurrenceStartAt
router.delete('/:orgId/agenda/events/:eventId/occurrences/:occurrenceStartAt', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const eventId = String(req.params.eventId);
        const userId = req.user!.sub;

        const occurrenceStartAt = new Date(decodeURIComponent(String(req.params.occurrenceStartAt)));
        if (isNaN(occurrenceStartAt.getTime())) {
            res.status(400).json({ error: 'occurrenceStartAt invalide.' });
            return;
        }

        const result = await cancelOccurrence(userId, orgId, eventId, occurrenceStartAt);
        handleResult(res, result, 200, ({ eventId, occurrenceStartAt }) => ({ success: true, eventId, occurrenceStartAt }));
    } catch (error) {
        console.error('[DELETE /agenda/events/:eventId/occurrences/:occurrenceStartAt]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// POST /:orgId/agenda/events/:eventId/attendees
router.post('/:orgId/agenda/events/:eventId/attendees', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const eventId = String(req.params.eventId);
        const userId = req.user!.sub;
        const parsed = attendeesSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid data' });
            return;
        }

        const result = await addAttendees(userId, orgId, eventId, parsed.data.userIds);
        handleResult(res, result, 201, (attendees) => ({ attendees }));
    } catch (error) {
        console.error('[POST /agenda/events/:eventId/attendees]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// DELETE /:orgId/agenda/events/:eventId/attendees/:userId
router.delete('/:orgId/agenda/events/:eventId/attendees/:userId', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const eventId = String(req.params.eventId);
        const targetUserId = String(req.params.userId);
        const userId = req.user!.sub;
        const result = await removeAttendee(userId, orgId, eventId, targetUserId);
        handleResult(res, result, 200, ({ eventId, userId }) => ({ success: true, eventId, userId }));
    } catch (error) {
        console.error('[DELETE /agenda/events/:eventId/attendees/:userId]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// PATCH /:orgId/agenda/events/:eventId/rsvp
router.patch('/:orgId/agenda/events/:eventId/rsvp', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const eventId = String(req.params.eventId);
        const userId = req.user!.sub;
        const parsed = rsvpSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid data' });
            return;
        }

        const result = await respondToInvite(userId, orgId, eventId, parsed.data.status);
        handleResult(res, result, 200, (attendee) => ({ attendee }));
    } catch (error) {
        console.error('[PATCH /agenda/events/:eventId/rsvp]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// POST /:orgId/agenda/events/:eventId/reminders
router.post('/:orgId/agenda/events/:eventId/reminders', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const eventId = String(req.params.eventId);
        const userId = req.user!.sub;
        const parsed = reminderSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid data' });
            return;
        }

        const result = await addReminder(userId, orgId, eventId, parsed.data.minutesBefore);
        handleResult(res, result, 201, (reminder) => ({ reminder }));
    } catch (error) {
        console.error('[POST /agenda/events/:eventId/reminders]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// DELETE /:orgId/agenda/events/:eventId/reminders/:reminderId
router.delete('/:orgId/agenda/events/:eventId/reminders/:reminderId', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const eventId = String(req.params.eventId);
        const reminderId = String(req.params.reminderId);
        const userId = req.user!.sub;
        const result = await removeReminder(userId, orgId, eventId, reminderId);
        handleResult(res, result, 200, ({ reminderId }) => ({ success: true, reminderId }));
    } catch (error) {
        console.error('[DELETE /agenda/events/:eventId/reminders/:reminderId]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// ─── Partage en lecture seule de mon agenda par lien iCal ───────────────────
// Volontairement distinct des connexions Google (googleCalendarConnections.ts)
// : ici, aucun compte externe n'est impliqué, juste une URL secrète que
// n'importe quel client calendrier (Apple, Outlook, un autre Synco...) peut
// interroger périodiquement. Voir icsFeedService.ts pour la portée exacte
// (mes événements uniquement, jamais les calendriers de collègues consultés
// via CalendarAccessGrant).

// GET /:orgId/agenda/feed-token — état actuel (lien existant ou non)
router.get('/:orgId/agenda/feed-token', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const result = await getFeedTokenStatus(req.user!.sub, String(req.params.orgId));
        handleResult(res, result, 200);
    } catch (error) {
        console.error('[GET /agenda/feed-token]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// POST /:orgId/agenda/feed-token/regenerate — (re)génère le lien, invalide l'ancien
router.post('/:orgId/agenda/feed-token/regenerate', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const result = await regenerateFeedToken(req.user!.sub, String(req.params.orgId));
        handleResult(res, result, 200);
    } catch (error) {
        console.error('[POST /agenda/feed-token/regenerate]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// DELETE /:orgId/agenda/feed-token — désactive le partage (supprime le lien)
router.delete('/:orgId/agenda/feed-token', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const result = await disableFeedToken(req.user!.sub, String(req.params.orgId));
        handleResult(res, result, 200);
    } catch (error) {
        console.error('[DELETE /agenda/feed-token]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

export default router;

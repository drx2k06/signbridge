import 'dotenv/config';
import http from 'http';
import express from 'express';
import cors from 'cors';
import { WebSocketServer, WebSocket } from 'ws';
import {
  CanonicalMessage,
  RecognitionEvent,
  SpeechTranscriptEvent,
  SystemState,
  LatencyMetricRecord,
  ISL_VOCABULARY,
  DEMO_SCENARIO_PRESETS
} from '@signbridge/types';
import { sessionStore } from './store';
import { conversationalAgent } from './agent';
import { speechService } from './speech';

const app = express();
const allowedOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean)
  : null;
app.use(cors(allowedOrigins && allowedOrigins.length > 0 ? { origin: allowedOrigins } : undefined));
app.use(express.json());

const PORT = process.env.PORT || 4000;
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (request, socket, head) => {
  try {
    const host = request.headers.host || 'localhost';
    const { pathname } = new URL(request.url || '/', `http://${host}`);
    if (pathname === '/api/ws' || pathname === '/ws') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } else {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    }
  } catch {
    socket.destroy();
  }
});

interface ClientConnection {
  ws: WebSocket;
  sessionId: string;
  clientId: string;
  role: 'isl_signer' | 'speech_speaker' | 'observer';
  isAlive: boolean;
}

const activeClients = new Map<WebSocket, ClientConnection>();

const heartbeatInterval = setInterval(() => {
  for (const [ws, client] of activeClients.entries()) {
    if (!client.isAlive) {
      activeClients.delete(ws);
      ws.terminate();
      continue;
    }
    client.isAlive = false;
    if (ws.readyState === WebSocket.OPEN) {
      ws.ping();
    }
  }
}, 25000);
heartbeatInterval.unref();

wss.on('close', () => {
  clearInterval(heartbeatInterval);
});

function safeSend(ws: WebSocket, payload: string) {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(payload);
    } catch (err) {
      console.error('WebSocket send error:', err);
    }
  }
}

function broadcast(sessionId: string, event: string, data: any, excludeWs?: WebSocket) {
  const payload = JSON.stringify({ event, data, timestamp: Date.now() });
  for (const [ws, client] of activeClients.entries()) {
    if (client.sessionId === sessionId && ws.readyState === WebSocket.OPEN && ws !== excludeWs) {
      safeSend(ws, payload);
    }
  }
}

wss.on('connection', (ws: WebSocket, req?: http.IncomingMessage) => {
  let initialSessionId = 'main-room';
  let initialRole: ClientConnection['role'] = 'observer';

  if (req?.url) {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const qSession = url.searchParams.get('sessionId');
      const qRole = url.searchParams.get('role');
      if (qSession) initialSessionId = qSession;
      if (qRole === 'isl_signer' || qRole === 'speech_speaker' || qRole === 'observer') {
        initialRole = qRole;
      }
    } catch {
      // Ignore malformed query string
    }
  }

  let currentClient: ClientConnection = {
    ws,
    sessionId: initialSessionId,
    clientId: 'client_' + Math.random().toString(36).substring(2, 9),
    role: initialRole,
    isAlive: true
  };
  activeClients.set(ws, currentClient);

  ws.on('pong', () => {
    currentClient.isAlive = true;
  });

  // Send initial session state
  const session = sessionStore.getOrCreateSession(currentClient.sessionId);
  safeSend(ws, JSON.stringify({
    event: 'session.state',
    data: {
      session,
      vocabulary: ISL_VOCABULARY,
      latencyMetrics: sessionStore.getLatencySummary()
    }
  }));

  ws.on('message', async (messageData: string) => {
    try {
      const parsed = JSON.parse(messageData.toString());
      const { event, data } = parsed;

      switch (event) {
        case 'session.join': {
          currentClient.sessionId = data.sessionId || 'main-room';
          currentClient.role = data.role || 'observer';
          if (data.clientName) {
            sessionStore.addParticipant(currentClient.sessionId, {
              id: currentClient.clientId,
              name: data.clientName,
              role: currentClient.role,
              preferredLanguage: data.preferredLanguage || 'en'
            });
          }
          const currentSession = sessionStore.getOrCreateSession(currentClient.sessionId);
          broadcast(currentClient.sessionId, 'session.updated', { session: currentSession });
          break;
        }

        case 'vision.prediction': {
          // Broadcast live vision provisional sign
          broadcast(currentClient.sessionId, 'vision.provisional', data);
          break;
        }

        case 'vision.final': {
          // Finalized ISL sign
          const recognition: RecognitionEvent = data;
          const vocabItem = ISL_VOCABULARY.find((v: any) => v.sign === recognition.sign);
          const text = vocabItem ? vocabItem.canonicalSentence : recognition.label;

          const canonicalMsg: CanonicalMessage = {
            id: 'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
            sessionId: currentClient.sessionId,
            speakerId: currentClient.clientId,
            speakerRole: 'isl_signer',
            speakerName: 'ISL Signer',
            modality: 'isl',
            text: text,
            normalizedText: text,
            confidence: recognition.confidence,
            alternatives: recognition.alternatives,
            language: 'en',
            timestamp: Date.now(),
            status: recognition.confidence < 0.65 ? 'low_confidence' : 'final',
            latencyMs: recognition.latencyMs
          };

          sessionStore.addMessage(currentClient.sessionId, canonicalMsg);
          broadcast(currentClient.sessionId, 'message.created', canonicalMsg);

          // Trigger LLM Communication Agent
          if (canonicalMsg.status === 'final') {
            broadcast(currentClient.sessionId, 'system.state', { state: 'THINKING' });
            const history = sessionStore.getMessages(currentClient.sessionId);
            const agentResponse = await conversationalAgent.processMessage({
              sessionId: currentClient.sessionId,
              replyToMessage: canonicalMsg,
              conversationHistory: history
            });

            // Add Assistant turn
            const assistantMsg: CanonicalMessage = {
              id: 'msg_' + Date.now() + '_agent',
              sessionId: currentClient.sessionId,
              speakerId: 'agent_assistant',
              speakerRole: 'assistant',
              speakerName: 'Communication Assistant',
              modality: 'text',
              text: agentResponse.text,
              normalizedText: agentResponse.text,
              confidence: 1.0,
              language: 'en',
              timestamp: Date.now(),
              status: 'final',
              translations: agentResponse.translations,
              latencyMs: agentResponse.latencyMs
            };

            sessionStore.addMessage(currentClient.sessionId, assistantMsg);
            broadcast(currentClient.sessionId, 'message.created', assistantMsg);
            broadcast(currentClient.sessionId, 'agent.response', agentResponse);
            broadcast(currentClient.sessionId, 'system.state', { state: 'RESPONDING' });

            // Record turn metrics
            sessionStore.recordLatency({
              turnId: canonicalMsg.id,
              visionLatencyMs: recognition.latencyMs,
              agentResponseLatencyMs: agentResponse.latencyMs,
              totalTurnLatencyMs: recognition.latencyMs + agentResponse.latencyMs,
              timestamp: Date.now()
            });
            broadcast(currentClient.sessionId, 'metrics.updated', sessionStore.getLatencySummary());
          }
          break;
        }

        case 'speech.partial': {
          broadcast(currentClient.sessionId, 'speech.streaming', data);
          break;
        }

        case 'speech.final': {
          const speechEvent: SpeechTranscriptEvent = data;
          const normalized = speechService.normalizeTranscript(speechEvent.transcript);

          const canonicalMsg: CanonicalMessage = {
            id: 'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
            sessionId: currentClient.sessionId,
            speakerId: currentClient.clientId,
            speakerRole: 'speech_speaker',
            speakerName: 'Hearing User',
            modality: 'speech',
            text: normalized,
            normalizedText: normalized,
            confidence: speechEvent.confidence || 0.95,
            language: speechEvent.language || 'en',
            timestamp: Date.now(),
            status: 'final'
          };

          sessionStore.addMessage(currentClient.sessionId, canonicalMsg);
          broadcast(currentClient.sessionId, 'message.created', canonicalMsg);

          // Agent processes spoken input
          broadcast(currentClient.sessionId, 'system.state', { state: 'THINKING' });
          const history = sessionStore.getMessages(currentClient.sessionId);
          const agentResponse = await conversationalAgent.processMessage({
            sessionId: currentClient.sessionId,
            replyToMessage: canonicalMsg,
            conversationHistory: history
          });

          const assistantMsg: CanonicalMessage = {
            id: 'msg_' + Date.now() + '_agent',
            sessionId: currentClient.sessionId,
            speakerId: 'agent_assistant',
            speakerRole: 'assistant',
            speakerName: 'Communication Assistant',
            modality: 'text',
            text: agentResponse.text,
            normalizedText: agentResponse.text,
            confidence: 1.0,
            language: 'en',
            timestamp: Date.now(),
            status: 'final',
            translations: agentResponse.translations,
            latencyMs: agentResponse.latencyMs
          };

          sessionStore.addMessage(currentClient.sessionId, assistantMsg);
          broadcast(currentClient.sessionId, 'message.created', assistantMsg);
          broadcast(currentClient.sessionId, 'agent.response', agentResponse);
          broadcast(currentClient.sessionId, 'system.state', { state: 'IDLE' });

          sessionStore.recordLatency({
            turnId: canonicalMsg.id,
            speechFinalLatencyMs: 250,
            agentResponseLatencyMs: agentResponse.latencyMs,
            totalTurnLatencyMs: 250 + agentResponse.latencyMs,
            timestamp: Date.now()
          });
          broadcast(currentClient.sessionId, 'metrics.updated', sessionStore.getLatencySummary());
          break;
        }

        case 'message.create': {
          const rawMsg = data;
          const canonicalMsg: CanonicalMessage = {
            id: 'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
            sessionId: currentClient.sessionId,
            speakerId: currentClient.clientId,
            speakerRole: rawMsg.speakerRole || currentClient.role,
            speakerName: rawMsg.speakerName || 'Participant',
            modality: rawMsg.modality || 'text',
            text: rawMsg.text,
            normalizedText: rawMsg.text,
            confidence: 1.0,
            language: rawMsg.language || 'en',
            timestamp: Date.now(),
            status: 'final'
          };
          sessionStore.addMessage(currentClient.sessionId, canonicalMsg);
          broadcast(currentClient.sessionId, 'message.created', canonicalMsg);
          break;
        }

        case 'session.clear': {
          sessionStore.clearSession(currentClient.sessionId);
          broadcast(currentClient.sessionId, 'session.cleared', { sessionId: currentClient.sessionId });
          break;
        }

        case 'metric.record': {
          sessionStore.recordLatency(data);
          broadcast(currentClient.sessionId, 'metrics.updated', sessionStore.getLatencySummary());
          break;
        }
      }
    } catch (err) {
      console.error('Error handling WebSocket message:', err);
    }
  });

  ws.on('error', (err) => {
    console.error('WebSocket client error:', err);
    activeClients.delete(ws);
  });

  ws.on('close', () => {
    activeClients.delete(ws);
    sessionStore.removeParticipant(currentClient.sessionId, currentClient.clientId);
    const session = sessionStore.getSession(currentClient.sessionId);
    if (session) {
      broadcast(currentClient.sessionId, 'session.updated', { session });
    }
  });
});

// REST Endpoints
app.get('/api/health', (req, res) => {
  res.json({
    status: 'healthy',
    service: 'SignBridge2Vision Real-Time Gateway',
    timestamp: new Date().toISOString(),
    activeConnections: activeClients.size,
    wsPaths: ['/api/ws', '/ws'],
    environment: process.env.VERCEL ? 'vercel' : 'local',
    version: '1.0.0'
  });
});

app.get('/api/ws', (req, res) => {
  res.status(426).json({
    error: 'Upgrade Required',
    message: 'Connect via WebSocket (ws:// or wss://) to /api/ws'
  });
});

app.get('/api/vocabulary', (req, res) => {
  res.json(ISL_VOCABULARY);
});

app.get('/api/presets', (req, res) => {
  res.json(DEMO_SCENARIO_PRESETS);
});

app.get('/api/sessions/:id', (req, res) => {
  const session = sessionStore.getSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  res.json(session);
});

app.get('/api/metrics', (req, res) => {
  res.json(sessionStore.getLatencySummary());
});

if (!process.env.VERCEL) {
  server.listen(PORT, () => {
    console.log(`===================================================`);
    console.log(`SignBridge2Vision Gateway running on port ${PORT}`);
    console.log(`WebSocket endpoints: ws://localhost:${PORT}/api/ws and /ws`);
    console.log(`Health check:        http://localhost:${PORT}/api/health`);
    console.log(`===================================================`);
  });
}

export default server;

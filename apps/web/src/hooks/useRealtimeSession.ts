'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import {
  CanonicalMessage,
  ConversationSession,
  SystemState,
  SupportedLanguage,
  SpeakerRole,
  RecognitionEvent,
  SpeechTranscriptEvent,
  LatencySummary
} from '@signbridge/types';

function resolveWebSocketUrl(): string {
  const configured = process.env.NEXT_PUBLIC_WS_URL?.trim();
  if (configured) {
    if (configured.startsWith('/') && typeof window !== 'undefined') {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${proto}//${window.location.host}${configured}`;
    }
    return configured;
  }

  if (typeof window !== 'undefined') {
    const isLocalNextDev =
      (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') &&
      window.location.port === '3000';
    if (isLocalNextDev) {
      return 'ws://localhost:4000/ws';
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/api/ws`;
  }

  return 'ws://localhost:4000/ws';
}

export function useRealtimeSession(sessionId: string = 'main-room', userRole: SpeakerRole = 'isl_signer') {
  const [session, setSession] = useState<ConversationSession | null>(null);
  const [messages, setMessages] = useState<CanonicalMessage[]>([]);
  const [systemState, setSystemState] = useState<SystemState>('IDLE');
  const [isConnected, setIsConnected] = useState<boolean>(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [activeLanguage, setActiveLanguage] = useState<SupportedLanguage>('en');
  const [partialSpeech, setPartialSpeech] = useState<string>('');
  const [activeProvisionalSign, setActiveProvisionalSign] = useState<{ sign: string; label: string; confidence: number } | null>(null);
  const [latencyMetrics, setLatencyMetrics] = useState<{ overall: LatencySummary; visionSummary: LatencySummary; agentSummary: LatencySummary } | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptRef = useRef<number>(0);
  const isUnmountedRef = useRef<boolean>(false);
  const activeLanguageRef = useRef<SupportedLanguage>(activeLanguage);

  useEffect(() => {
    activeLanguageRef.current = activeLanguage;
  }, [activeLanguage]);

  const connect = useCallback(() => {
    if (isUnmountedRef.current || typeof window === 'undefined') return;
    if (
      wsRef.current &&
      (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    try {
      const wsUrl = resolveWebSocketUrl();
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (isUnmountedRef.current) {
          ws.close();
          return;
        }
        reconnectAttemptRef.current = 0;
        setIsConnected(true);
        setConnectionError(null);
        setSystemState('IDLE');
        // Join session room
        ws.send(JSON.stringify({
          event: 'session.join',
          data: {
            sessionId,
            role: userRole,
            clientName: userRole === 'isl_signer' ? 'ISL Communicator' : 'Hearing Partner',
            preferredLanguage: activeLanguageRef.current
          }
        }));
      };

      ws.onmessage = (event) => {
        try {
          const parsed = JSON.parse(event.data);
          const { event: evType, data } = parsed;

          switch (evType) {
            case 'session.state': {
              if (data.session) {
                setSession(data.session);
                setMessages(data.session.messages || []);
                setActiveLanguage(data.session.activeLanguage || 'en');
              }
              if (data.latencyMetrics) {
                setLatencyMetrics(data.latencyMetrics);
              }
              break;
            }

            case 'session.updated': {
              if (data.session) {
                setSession(data.session);
                setMessages(data.session.messages || []);
              }
              break;
            }

            case 'message.created': {
              setMessages((prev) => {
                // Avoid duplicate messages
                if (prev.some(m => m.id === data.id)) return prev;
                return [...prev, data];
              });
              setPartialSpeech('');
              break;
            }

            case 'vision.provisional': {
              setActiveProvisionalSign(data);
              setSystemState('SIGNING');
              break;
            }

            case 'speech.streaming': {
              setPartialSpeech(data.transcript);
              setSystemState('LISTENING');
              break;
            }

            case 'system.state': {
              if (data.state) {
                setSystemState(data.state);
              }
              break;
            }

            case 'metrics.updated': {
              setLatencyMetrics(data);
              break;
            }

            case 'session.cleared': {
              setMessages([]);
              break;
            }
          }
        } catch (err) {
          console.error('Error parsing WS message:', err);
        }
      };

      ws.onclose = () => {
        wsRef.current = null;
        setIsConnected(false);
        if (isUnmountedRef.current) return;
        setSystemState('RECONNECTING');
        // Exponential backoff reconnect (1s -> 2s -> 4s -> 8s -> max 15s)
        const delayMs = Math.min(1000 * Math.pow(2, reconnectAttemptRef.current), 15000);
        reconnectAttemptRef.current += 1;
        if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = setTimeout(connect, delayMs);
      };

      ws.onerror = (err) => {
        console.warn('WebSocket connection notice:', err);
        setConnectionError('Real-time gateway connection interrupted; reconnecting...');
      };
    } catch (err) {
      setIsConnected(false);
      setConnectionError(err instanceof Error ? err.message : 'WebSocket initialization failed');
    }
  }, [sessionId, userRole]);

  useEffect(() => {
    isUnmountedRef.current = false;
    connect();
    return () => {
      isUnmountedRef.current = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [connect]);

  const sendFinalISLSign = useCallback((recognition: RecognitionEvent) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        event: 'vision.final',
        data: recognition
      }));
    } else {
      // Local fallback simulation if gateway disconnected
      const fallbackMsg: CanonicalMessage = {
        id: 'msg_local_' + Date.now(),
        sessionId,
        speakerId: 'user_local',
        speakerRole: 'isl_signer',
        speakerName: 'ISL Signer (Offline)',
        modality: 'isl',
        text: recognition.label,
        normalizedText: recognition.label,
        confidence: recognition.confidence,
        alternatives: recognition.alternatives,
        language: activeLanguage,
        timestamp: Date.now(),
        status: recognition.confidence < 0.65 ? 'low_confidence' : 'final'
      };
      setMessages(prev => [...prev, fallbackMsg]);
    }
  }, [sessionId, activeLanguage]);

  const sendFinalSpeech = useCallback((transcript: string, confidence: number = 0.95) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        event: 'speech.final',
        data: {
          sessionId,
          speakerId: 'speech_user',
          transcript,
          isFinal: true,
          confidence,
          language: activeLanguage,
          timestamp: Date.now()
        } as SpeechTranscriptEvent
      }));
    } else {
      const fallbackMsg: CanonicalMessage = {
        id: 'msg_speech_local_' + Date.now(),
        sessionId,
        speakerId: 'speech_local',
        speakerRole: 'speech_speaker',
        speakerName: 'Hearing User (Offline)',
        modality: 'speech',
        text: transcript,
        normalizedText: transcript,
        confidence,
        language: activeLanguage,
        timestamp: Date.now(),
        status: 'final'
      };
      setMessages(prev => [...prev, fallbackMsg]);
    }
  }, [sessionId, activeLanguage]);

  const sendTextMessage = useCallback((text: string, speakerRole: SpeakerRole = userRole) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        event: 'message.create',
        data: {
          sessionId,
          text,
          speakerRole,
          speakerName: speakerRole === 'isl_signer' ? 'ISL Signer' : 'Hearing User',
          modality: 'text',
          language: activeLanguage
        }
      }));
    } else {
      const fallbackMsg: CanonicalMessage = {
        id: 'msg_text_' + Date.now(),
        sessionId,
        speakerId: 'text_local',
        speakerRole,
        speakerName: speakerRole === 'isl_signer' ? 'ISL Signer' : 'Hearing User',
        modality: 'text',
        text,
        normalizedText: text,
        confidence: 1.0,
        language: activeLanguage,
        timestamp: Date.now(),
        status: 'final'
      };
      setMessages(prev => [...prev, fallbackMsg]);
    }
  }, [sessionId, userRole, activeLanguage]);

  const clearSession = useCallback(() => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ event: 'session.clear', data: { sessionId } }));
    }
    setMessages([]);
  }, [sessionId]);

  return {
    session,
    messages,
    systemState,
    setSystemState,
    isConnected,
    connectionError,
    activeLanguage,
    setActiveLanguage,
    partialSpeech,
    activeProvisionalSign,
    latencyMetrics,
    sendFinalISLSign,
    sendFinalSpeech,
    sendTextMessage,
    clearSession
  };
}

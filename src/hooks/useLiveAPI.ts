import { useState, useCallback, useRef, useEffect } from 'react';
import { GoogleGenAI, LiveServerMessage, Modality } from "@google/genai";
import { floatTo16BitPCM, arrayBufferToBase64, base64ToArrayBuffer, pcm16ToFloat32 } from '../lib/audio-processing';

const MODEL = "gemini-3.1-flash-live-preview";

export interface LiveAPIState {
  isConnected: boolean;
  isConnecting: boolean;
  error: string | null;
  transcript: { text: string; role: 'user' | 'model' }[];
  isTalking: boolean;
}

export const useLiveAPI = (systemInstruction: string) => {
  const [state, setState] = useState<LiveAPIState>({
    isConnected: false,
    isConnecting: false,
    error: null,
    transcript: [],
    isTalking: false,
  });

  const sessionRef = useRef<any>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const audioQueueRef = useRef<Float32Array[]>([]);
  const isPlayingRef = useRef(false);
  const nextPlayTimeRef = useRef(0);

  const cleanup = useCallback(() => {
    if (sessionRef.current) {
      sessionRef.current.close();
      sessionRef.current = null;
    }
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }
    if (audioContextRef.current) {
      audioContextRef.current.close();
      audioContextRef.current = null;
    }
    setState(prev => ({ ...prev, isConnected: false, isConnecting: false, isTalking: false }));
    isPlayingRef.current = false;
    audioQueueRef.current = [];
  }, []);

  const playAudioChunk = useCallback((floatData: Float32Array) => {
    if (!audioContextRef.current) return;

    const buffer = audioContextRef.current.createBuffer(1, floatData.length, 24000); // Live API usually returns 24kHz or model specific
    buffer.copyToChannel(floatData, 0);

    const source = audioContextRef.current.createBufferSource();
    source.buffer = buffer;
    source.connect(audioContextRef.current.destination);

    // Schedule playback for gapless
    const startTime = Math.max(audioContextRef.current.currentTime, nextPlayTimeRef.current);
    source.start(startTime);
    nextPlayTimeRef.current = startTime + buffer.duration;
    
    setState(prev => ({ ...prev, isTalking: true }));
    source.onended = () => {
      // Logic to detect if it's the last chunk could be added
      if (audioContextRef.current && audioContextRef.current.currentTime >= nextPlayTimeRef.current - 0.1) {
        setState(prev => ({ ...prev, isTalking: false }));
      }
    };
  }, []);

  const connect = useCallback(async () => {
    if (state.isConnected || state.isConnecting) return;

    setState(prev => ({ ...prev, isConnecting: true, error: null }));

    try {
      const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
      
      // Initialize Audio
      audioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({
        sampleRate: 16000, // We record at 16k for the API
      });

      streamRef.current = await navigator.mediaDevices.getUserMedia({ audio: true });
      const source = audioContextRef.current.createMediaStreamSource(streamRef.current);
      
      // ScriptProcessor is simple for this demo, though AudioWorklet is better for prod
      processorRef.current = audioContextRef.current.createScriptProcessor(4096, 1, 1);
      
      const sessionPromise = ai.live.connect({
        model: MODEL,
        callbacks: {
          onopen: () => {
            console.log("Live connection opened");
            setState(prev => ({ ...prev, isConnected: true, isConnecting: false }));
            
            // Start sending audio
            processorRef.current?.connect(audioContextRef.current!.destination); // Must connect to dest to trigger onaudioprocess
            source.connect(processorRef.current!);
            
            processorRef.current!.onaudioprocess = (e) => {
              const inputData = e.inputBuffer.getChannelData(0);
              const pcmData = floatTo16BitPCM(inputData);
              const base64Audio = arrayBufferToBase64(pcmData);
              
              sessionPromise.then(session => {
                session.sendRealtimeInput({
                  audio: { data: base64Audio, mimeType: 'audio/pcm;rate=16000' }
                });
              });
            };
          },
          onmessage: async (message: LiveServerMessage) => {
            // Handle model audio output
            if (message.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data) {
              const base64Audio = message.serverContent.modelTurn.parts[0].inlineData.data;
              const arrayBuffer = base64ToArrayBuffer(base64Audio);
              const pcm16 = new Int16Array(arrayBuffer);
              const float32 = pcm16ToFloat32(pcm16);
              playAudioChunk(float32);
            }

            // Handle tool calls, interruptions, transcripts
            if (message.serverContent?.interrupted) {
              // Interruption: clear queue and stop current playback if possible
              // Note: Stopping specific BufferSource is hard without keeping refs to all active ones
              nextPlayTimeRef.current = audioContextRef.current?.currentTime || 0;
              setState(prev => ({ ...prev, isTalking: false }));
            }

            // Handle transcripts if enabled
            if (message.serverContent?.modelTurn?.parts?.[0]?.text) {
              const text = message.serverContent.modelTurn.parts[0].text;
               setState(prev => ({
                ...prev,
                transcript: [...prev.transcript, { text, role: 'model' }]
              }));
            }
          },
          onclose: (e) => {
            console.log("Live connection closed", e);
            cleanup();
          },
          onerror: (e) => {
            console.error("Live mistake", e);
            setState(prev => ({ ...prev, error: "Connection error. Please try again." }));
            cleanup();
          }
        },
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: "Zephyr" } },
          },
          systemInstruction,
          // Transcriptions optional but good for UI
          outputAudioTranscription: {},
        }
      });

      sessionRef.current = await sessionPromise;
      
    } catch (err) {
      console.error(err);
      setState(prev => ({ ...prev, isConnecting: false, error: (err as Error).message }));
      cleanup();
    }
  }, [state.isConnected, state.isConnecting, cleanup, playAudioChunk, systemInstruction]);

  useEffect(() => {
    return () => cleanup();
  }, [cleanup]);

  const sendText = useCallback(async (text: string) => {
    if (!sessionRef.current || !text.trim()) return;

    try {
      await sessionRef.current.send({
        parts: [{ text }]
      });
      setState(prev => ({
        ...prev,
        transcript: [...prev.transcript, { text, role: 'user' }]
      }));
    } catch (err) {
      console.error("Failed to send text:", err);
    }
  }, []);

  return { ...state, connect, disconnect: cleanup, sendText };
};

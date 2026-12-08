import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Loader2, RefreshCw } from 'lucide-react';
import { AvatarLightbox, type AvatarPreviewTarget } from './components/AvatarLightbox';
import { BaleModal } from './components/BaleModal';
import { ConnectorBar } from './components/ConnectorBar';
import { Header } from './components/Header';
import { LookupForm } from './components/LookupForm';
import { PrivacyNoticeDialog } from './components/PrivacyNoticeDialog';
import { ResultCard } from './components/ResultCard';
import { RubikaModal } from './components/RubikaModal';
import { TelegramModal } from './components/TelegramModal';
import { WhatsAppModal } from './components/WhatsAppModal';
import {
  bootstrapWorkspace,
  buildWebSocketUrl,
  checkEngineHealth,
  disconnectAllConnectors,
  disconnectBale,
  disconnectRubika,
  disconnectTelegram,
  disconnectWhatsApp,
  runPhoneLookup,
} from './lib/api';
import { isNewerState } from './lib/stateOrder';
import type {
  ConnectorState,
  LookupProfile,
  NormalizedPhone,
  PlatformId,
  ServerEvent,
} from './types';

/**
 * Placeholder states sort below anything the engine reports (`''` is lower than any ISO
 * timestamp), so the first real state always wins regardless of arrival order.
 */
const INITIAL_STATES: Record<PlatformId, ConnectorState> = {
  telegram: {
    platform: 'telegram',
    status: 'disconnected',
    updatedAt: '',
    revision: 0,
  },
  whatsapp: {
    platform: 'whatsapp',
    status: 'disconnected',
    updatedAt: '',
    revision: 0,
  },
  bale: {
    platform: 'bale',
    status: 'disconnected',
    updatedAt: '',
    revision: 0,
  },
  rubika: {
    platform: 'rubika',
    status: 'disconnected',
    updatedAt: '',
    revision: 0,
  },
};

const HEALTH_POLL_MS = 10_000;
const WS_RECONNECT_MIN_MS = 1_000;
const WS_RECONNECT_MAX_MS = 8_000;

export function App() {
  const [workspaceId, setWorkspaceId] = useState<string>('');
  const [states, setStates] = useState<Record<PlatformId, ConnectorState>>(INITIAL_STATES);
  const [hasDefaultTelegramApi, setHasDefaultTelegramApi] = useState(false);

  const [bootError, setBootError] = useState<string | null>(null);
  const [booting, setBooting] = useState(true);
  const [engineOnline, setEngineOnline] = useState(true);
  /** Bumped whenever the embedded engine comes back, to force a fresh socket. */
  const [engineEpoch, setEngineEpoch] = useState(0);

  const [telegramModalOpen, setTelegramModalOpen] = useState(false);
  const [whatsappModalOpen, setWhatsappModalOpen] = useState(false);
  const [baleModalOpen, setBaleModalOpen] = useState(false);
  const [rubikaModalOpen, setRubikaModalOpen] = useState(false);
  const [privacyModalOpen, setPrivacyModalOpen] = useState(false);
  const [avatarPreview, setAvatarPreview] = useState<AvatarPreviewTarget | null>(null);

  const [selectedPlatforms, setSelectedPlatforms] = useState<PlatformId[]>([
    'telegram',
    'whatsapp',
    'bale',
    'rubika',
  ]);
  const [searching, setSearching] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [activePhone, setActivePhone] = useState<NormalizedPhone | null>(null);
  const [queriedPlatforms, setQueriedPlatforms] = useState<PlatformId[]>([]);
  const [resultsByPlatform, setResultsByPlatform] = useState<Partial<Record<PlatformId, LookupProfile>>>({});
  const [disconnectingAll, setDisconnectingAll] = useState(false);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');

  const activeLookupRef = useRef<string | null>(null);

  /**
   * Single entry point for connector states. Anything older than what is already rendered is
   * dropped, so a slow REST response can never roll the UI back a step.
   */
  const updateConnectorState = useCallback((next: ConnectorState) => {
    setStates((prev) => {
      if (!isNewerState(next, prev[next.platform])) return prev;
      return { ...prev, [next.platform]: next };
    });
  }, []);

  const bootstrap = useCallback(async () => {
    setBooting(true);
    setBootError(null);
    try {
      const data = await bootstrapWorkspace();
      setWorkspaceId(data.workspaceId);
      setStates((prev) => ({
        telegram: isNewerState(data.states.telegram, prev.telegram)
          ? data.states.telegram
          : prev.telegram,
        whatsapp: isNewerState(data.states.whatsapp, prev.whatsapp)
          ? data.states.whatsapp
          : prev.whatsapp,
        bale: isNewerState(data.states.bale, prev.bale) ? data.states.bale : prev.bale,
        rubika: isNewerState(data.states.rubika, prev.rubika)
          ? data.states.rubika
          : prev.rubika,
      }));
      setHasDefaultTelegramApi(data.serverCapabilities.hasDefaultTelegramApi);
      setEngineOnline(true);
    } catch (err) {
      setBootError(err instanceof Error ? err.message : 'Failed to initialize the NexaID engine.');
    } finally {
      setBooting(false);
    }
  }, []);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  /**
   * Re-reads the connector states without showing the boot screen.
   *
   * A WebSocket reconnect does not replay what was missed: the app is backgrounded while the
   * user types the WhatsApp code, and Android may freeze the page for minutes. Without this the
   * UI would keep showing whatever it had before the pause, which looks like the flow "jumped
   * back" or "froze".
   */
  const resyncStates = useCallback(async () => {
    try {
      const data = await bootstrapWorkspace();
      setStates((prev) => ({
        telegram: isNewerState(data.states.telegram, prev.telegram)
          ? data.states.telegram
          : prev.telegram,
        whatsapp: isNewerState(data.states.whatsapp, prev.whatsapp)
          ? data.states.whatsapp
          : prev.whatsapp,
        bale: isNewerState(data.states.bale, prev.bale) ? data.states.bale : prev.bale,
        rubika: isNewerState(data.states.rubika, prev.rubika)
          ? data.states.rubika
          : prev.rubika,
      }));
      setEngineOnline(true);
    } catch {
      // The health watchdog owns engine recovery; a failed resync is not fatal on its own.
    }
  }, []);

  const resyncRef = useRef(resyncStates);
  useEffect(() => {
    resyncRef.current = resyncStates;
  }, [resyncStates]);

  // Watchdog: the embedded engine can be restarted by Android, so poll instead of assuming.
  // A recovery (offline -> online) re-reads the workspace and forces a fresh WebSocket.
  const engineOnlineRef = useRef(true);
  useEffect(() => {
    let cancelled = false;
    const timer = window.setInterval(async () => {
      const online = await checkEngineHealth();
      if (cancelled) return;

      setEngineOnline(online);
      if (!online) {
        engineOnlineRef.current = false;
        return;
      }

      if (!engineOnlineRef.current) {
        engineOnlineRef.current = true;
        setEngineEpoch((value) => value + 1);
        void bootstrap();
      }
    }, HEALTH_POLL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [bootstrap]);

  useEffect(() => {
    if (!workspaceId) return;

    let socket: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let reconnectDelay = WS_RECONNECT_MIN_MS;
    let closedByEffect = false;

    const scheduleReconnect = () => {
      if (closedByEffect) return;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      reconnectTimer = window.setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, WS_RECONNECT_MAX_MS);
    };

    const connect = () => {
      if (closedByEffect) return;
      socket?.close();

      const nextSocket = new WebSocket(buildWebSocketUrl(workspaceId));
      socket = nextSocket;

      nextSocket.onopen = () => {
        reconnectDelay = WS_RECONNECT_MIN_MS;
        // Catch up on anything that happened while the socket (or the page) was suspended.
        void resyncRef.current();
      };

      nextSocket.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data) as ServerEvent;
          if (payload.type === 'connector:state') {
            updateConnectorState(payload.state);
          } else if (payload.type === 'lookup:result') {
            if (activeLookupRef.current && activeLookupRef.current === payload.lookupId) {
              setResultsByPlatform((prev) => ({
                ...prev,
                [payload.result.platform]: payload.result,
              }));
            }
          }
        } catch {
          // Ignore malformed websocket frames
        }
      };

      nextSocket.onerror = () => {
        // `onclose` always follows; reconnecting there keeps a single retry path.
      };

      nextSocket.onclose = () => {
        if (socket !== nextSocket) return;
        scheduleReconnect();
      };
    };

    connect();

    // A phone that sleeps can leave a half-open socket behind. Reconnect as soon as the app is
    // visible again or the network returns instead of waiting for a failed write.
    const revive = () => {
      if (closedByEffect) return;
      if (document.visibilityState === 'hidden') return;
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
        return;
      }
      reconnectDelay = WS_RECONNECT_MIN_MS;
      connect();
    };

    document.addEventListener('visibilitychange', revive);
    window.addEventListener('online', revive);

    return () => {
      closedByEffect = true;
      document.removeEventListener('visibilitychange', revive);
      window.removeEventListener('online', revive);
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [workspaceId, engineEpoch, updateConnectorState]);

  const handleTogglePlatform = (platform: PlatformId) => {
    setSelectedPlatforms((prev) =>
      prev.includes(platform) ? prev.filter((item) => item !== platform) : [...prev, platform]
    );
  };

  const handleDisconnect = async (platform: PlatformId) => {
    if (!workspaceId) return;
    try {
      const { state } =
        platform === 'telegram'
          ? await disconnectTelegram(workspaceId)
          : platform === 'whatsapp'
            ? await disconnectWhatsApp(workspaceId)
            : platform === 'bale'
              ? await disconnectBale(workspaceId)
              : await disconnectRubika(workspaceId);
      updateConnectorState(state);
      setLiveAnnouncement(`${platform} session disconnected.`);
    } catch (err) {
      setLookupError(err instanceof Error ? err.message : `Failed to disconnect ${platform}.`);
    }
  };

  const handleDisconnectAll = async () => {
    if (!workspaceId) return;
    setDisconnectingAll(true);
    try {
      const { states: nextStates } = await disconnectAllConnectors(workspaceId);
      updateConnectorState(nextStates.telegram);
      updateConnectorState(nextStates.whatsapp);
      updateConnectorState(nextStates.bale);
      updateConnectorState(nextStates.rubika);
      setResultsByPlatform({});
      setActivePhone(null);
      setQueriedPlatforms([]);
      setLiveAnnouncement('All connected sessions were disconnected and wiped.');
    } catch (err) {
      setLookupError(err instanceof Error ? err.message : 'Failed to disconnect sessions.');
    } finally {
      setDisconnectingAll(false);
    }
  };

  const handleSubmitLookup = async (phone: string, defaultCountry: string) => {
    if (!workspaceId) return;
    if (selectedPlatforms.length === 0) {
      setLookupError('Select at least one messenger platform to query.');
      return;
    }

    setLookupError(null);
    setSearching(true);
    setResultsByPlatform({});
    setQueriedPlatforms(selectedPlatforms);
    setActivePhone(null);
    activeLookupRef.current = null;

    try {
      const response = await runPhoneLookup(workspaceId, {
        phone,
        defaultCountry,
        platforms: selectedPlatforms,
      });
      activeLookupRef.current = response.lookupId;
      setActivePhone(response.phone);

      const mapped: Partial<Record<PlatformId, LookupProfile>> = {};
      for (const item of response.results) {
        mapped[item.platform] = item;
      }
      setResultsByPlatform(mapped);
      setLiveAnnouncement(`Lookup finished for ${response.phone.international}.`);
    } catch (err) {
      setLookupError(err instanceof Error ? err.message : 'Lookup request failed.');
      setQueriedPlatforms([]);
    } finally {
      setSearching(false);
    }
  };

  const hasAnyConnection =
    states.telegram.status === 'connected' ||
    states.whatsapp.status === 'connected' ||
    states.bale.status === 'connected' ||
    states.rubika.status === 'connected';

  if (bootError) {
    return (
      <div className="app-shell">
        <div className="engine-failure glass-panel">
          <AlertTriangle size={34} color="var(--warning-color)" aria-hidden="true" />
          <h1>Local engine is not responding</h1>
          <p>{bootError}</p>
          <p className="field-hint">
            The NexaID engine runs inside this app. Make sure no battery saver is killing it, then
            retry.
          </p>
          <button type="button" className="btn btn-primary" onClick={() => void bootstrap()}>
            {booting ? (
              <Loader2 size={16} className="spin" aria-hidden="true" />
            ) : (
              <RefreshCw size={16} aria-hidden="true" />
            )}
            {booting ? 'Starting engine...' : 'Retry'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <div className="visually-hidden" aria-live="polite">
        {liveAnnouncement}
      </div>

      {!engineOnline && (
        <div className="engine-banner" role="status">
          <AlertTriangle size={16} aria-hidden="true" />
          Reconnecting to the local NexaID engine...
        </div>
      )}

      <Header
        hasAnyConnection={hasAnyConnection}
        onOpenPrivacy={() => setPrivacyModalOpen(true)}
        onDisconnectAll={handleDisconnectAll}
        disconnectingAll={disconnectingAll}
      />

      <main style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
        <ConnectorBar
          states={states}
          onOpenTelegram={() => setTelegramModalOpen(true)}
          onOpenWhatsApp={() => setWhatsappModalOpen(true)}
          onOpenBale={() => setBaleModalOpen(true)}
          onOpenRubika={() => setRubikaModalOpen(true)}
          onDisconnect={handleDisconnect}
        />

        <LookupForm
          states={states}
          selectedPlatforms={selectedPlatforms}
          onTogglePlatform={handleTogglePlatform}
          onSubmitLookup={handleSubmitLookup}
          searching={searching}
          error={lookupError}
        />

        {queriedPlatforms.length > 0 && (
          <section aria-labelledby="results-heading">
            <div className="results-header">
              <h2 id="results-heading" className="section-title">
                Live Profile Results {activePhone ? `— ${activePhone.international}` : ''}
              </h2>
            </div>

            <div className="results-grid">
              {queriedPlatforms.map((platform) => (
                <ResultCard
                  key={platform}
                  platform={platform}
                  loading={searching}
                  result={resultsByPlatform[platform]}
                  onInspectAvatar={setAvatarPreview}
                />
              ))}
            </div>
          </section>
        )}
      </main>

      {workspaceId && (
        <>
          <TelegramModal
            open={telegramModalOpen}
            workspaceId={workspaceId}
            state={states.telegram}
            hasDefaultTelegramApi={hasDefaultTelegramApi}
            onClose={() => setTelegramModalOpen(false)}
            onStateUpdate={updateConnectorState}
          />
          <WhatsAppModal
            open={whatsappModalOpen}
            workspaceId={workspaceId}
            state={states.whatsapp}
            onClose={() => setWhatsappModalOpen(false)}
            onStateUpdate={updateConnectorState}
          />
          <BaleModal
            open={baleModalOpen}
            workspaceId={workspaceId}
            state={states.bale}
            onClose={() => setBaleModalOpen(false)}
            onStateUpdate={updateConnectorState}
          />
          <RubikaModal
            open={rubikaModalOpen}
            workspaceId={workspaceId}
            state={states.rubika}
            onClose={() => setRubikaModalOpen(false)}
            onStateUpdate={updateConnectorState}
          />
        </>
      )}

      <PrivacyNoticeDialog open={privacyModalOpen} onClose={() => setPrivacyModalOpen(false)} />
      <AvatarLightbox target={avatarPreview} onClose={() => setAvatarPreview(null)} />
    </div>
  );
}
export default App;

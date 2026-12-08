import { useCallback, useEffect, useState } from 'react';
import type { RunnerStatus } from '@agent-hub/shared';
import type { Api } from './api.ts';

const ago = (iso?: string | null) => {
  if (!iso) return '—';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return s < 60 ? `${s} с назад` : s < 3600 ? `${Math.floor(s / 60)} мин назад` : `${Math.floor(s / 3600)} ч назад`;
};
const gb = (mb: number) => `${(mb / 1024).toFixed(1)} ГБ`;
const Bar = ({ pct }: { pct: number | null }) =>
  pct == null ? null : (
    <span className="meter" role="meter" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <span style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} className={pct > 90 ? 'hot' : pct > 70 ? 'warm' : ''} />
    </span>
  );

/** Runner workstation: liveness, heartbeat, load, agents, tools, queues, connection errors. */
export function WorkstationCard({ runner }: { runner: RunnerStatus }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 5000);
    return () => clearInterval(t);
  }, []);
  const m = runner.metrics;
  const hbAge = runner.heartbeatAt ? (Date.now() - Date.parse(runner.heartbeatAt)) / 1000 : Infinity;
  const stale = runner.online && hbAge > 60;
  if (!m) {
    return (
      <div className="card workstation">
        <strong>Рабочая станция</strong>
        <div className="muted small">{runner.online ? 'Ждём первый heartbeat от runner’а…' : 'Runner не подключён — данных нет.'}</div>
      </div>
    );
  }
  const memUsed = m.memory.totalMb - m.memory.freeMb;
  return (
    <div className={`card workstation ${runner.online && !stale ? 'online' : 'offline'}`}>
      <div className="ws-head">
        <strong>Рабочая станция {runner.host}</strong>
        <span className={`ws-state ${runner.online && !stale ? 'on' : ''}`}>{!runner.online ? 'Offline' : stale ? 'Нет heartbeat' : 'Online'}</span>
      </div>
      <div className="ws-grid small">
        <span className="muted">Heartbeat</span>
        <span>
          {ago(runner.heartbeatAt)} · runner {m.version}, работает {Math.round(m.uptimeSec / 60)} мин
        </span>
        <span className="muted">Сессия Windows</span>
        <span className={m.session === 'service' ? 'warn' : ''}>
          {m.session === 'interactive' ? 'пользовательская (вход в CLI доступен)' : m.session === 'service' ? 'служебная — входы Codex/Claude CLI пользователя недоступны' : 'не определена'}
        </span>
        <span className="muted">CPU</span>
        <span>
          <Bar pct={m.cpu.usagePct} /> {m.cpu.usagePct != null ? `${m.cpu.usagePct}%` : '—'} · {m.cpu.cores} ядер{m.cpu.load1 != null ? ` · load ${m.cpu.load1.toFixed(2)}` : ''}
        </span>
        <span className="muted">RAM</span>
        <span>
          <Bar pct={(memUsed / m.memory.totalMb) * 100} /> {gb(memUsed)} из {gb(m.memory.totalMb)}
        </span>
        <span className="muted">GPU</span>
        <span>
          {m.gpus.length
            ? m.gpus.map((g, i) => (
                <span key={i} className="ws-gpu">
                  {g.name}: <Bar pct={g.utilPct} /> {g.utilPct ?? '—'}% · VRAM {g.memUsedMb != null && g.memTotalMb ? `${gb(g.memUsedMb)} из ${gb(g.memTotalMb)}` : '—'}
                </span>
              ))
            : 'нет данных (nvidia-smi не найден)'}
        </span>
        <span className="muted">Диск</span>
        <span>
          {m.disk ? (
            <>
              <Bar pct={((m.disk.totalMb - m.disk.freeMb) / m.disk.totalMb) * 100} /> свободно {gb(m.disk.freeMb)} из {gb(m.disk.totalMb)}
            </>
          ) : (
            '—'
          )}
        </span>
        <span className="muted">Агенты</span>
        <span>{m.agents.active.length ? `работают: ${m.agents.active.map((a) => a.split('/')[1]).join(', ')}` : 'никто не работает'} · в очереди ходов: {m.agents.queued}</span>
        <span className="muted">Инструменты</span>
        <span>
          выполняется {m.tools.running} (GPU {m.tools.gpuRunning}) · в очереди {m.tools.queued}
        </span>
        <span className="muted">Соединение</span>
        <span>
          {m.connection.connectedAt ? `подключён ${ago(m.connection.connectedAt)}` : 'нет'} · переподключений: {m.connection.reconnects}
          {m.connection.lastError && (
            <span className="warn">
              {' '}
              · последняя ошибка ({ago(m.connection.lastErrorAt)}): {m.connection.lastError}
            </span>
          )}
        </span>
      </div>
    </div>
  );
}

interface SessionRow {
  id: string;
  user: string;
  method: string;
  createdAt: string;
  lastSeen: string;
  expiresAt: string;
  ip: string;
  userAgent: string;
  current?: boolean;
}

/** Browser sessions: where you are logged in; revoke one or all others. */
export function SessionsCard({ api }: { api: Api }) {
  const [rows, setRows] = useState<SessionRow[]>([]);
  const [err, setErr] = useState('');
  const load = useCallback(() => api.get<SessionRow[]>('/api/auth/sessions').then(setRows).catch((e) => setErr(e.message)), [api]);
  useEffect(() => {
    load();
  }, [load]);
  return (
    <div className="card sessions">
      <div className="prov-head">
        <strong>Активные сессии входа</strong>
        <button className="small" onClick={() => api.post('/api/auth/sessions/revoke-others').then(load)}>
          Завершить все, кроме текущей
        </button>
      </div>
      {err && <div className="error small">{err}</div>}
      <div className="small muted">Сессии хранятся на хабе (cookie HttpOnly, SameSite=Strict, Secure при HTTPS) и продлеваются при использовании.</div>
      {rows.map((s) => (
        <div key={s.id} className="session-row small">
          <span>
            <strong>{s.user}</strong> · {s.method === 'cf-access' ? 'Cloudflare Access' : 'токен'} · {s.ip || '—'}
            {s.current && <span className="tag">текущая</span>}
          </span>
          <span className="muted" title={s.userAgent}>
            активна {ago(s.lastSeen)} · до {new Date(s.expiresAt).toLocaleDateString()}
          </span>
          {!s.current && (
            <button className="small ghost danger" onClick={() => api.del(`/api/auth/sessions/${s.id}`).then(load)}>
              Завершить
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

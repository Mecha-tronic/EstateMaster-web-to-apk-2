import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle, Lock, ShieldCheck, Smartphone } from 'lucide-react';
import type { Landlord } from '../types';
import {
  MpesaConnection, disconnectMyMpesa, fetchMyMpesaConnection, registerMyMpesaConfirmations, requestMpesaChangeCode, saveMyMpesaConnection
} from '../lib/api';

const field = 'w-full bg-white border border-slate-300 rounded-lg p-2.5 text-slate-900 font-mono text-xs focus:outline-none focus:border-emerald-600 shadow-xs';
const label = 'block text-slate-700 font-semibold mb-1 text-xs';
const when = (iso?: string) => (iso ? new Date(iso).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' }) : '');

/**
 * A landlord connects THEIR OWN Safaricom Daraja app here, so tenants' M-Pesa prompts pay straight into the landlord's
 * own Paybill/Till. The three secrets are write-only: they are sent once, stored encrypted on the server, and never shown again.
 */
export const MpesaConnectionCard: React.FC<{ landlord: Landlord }> = ({ landlord }) => {
  const [status, setStatus] = useState<MpesaConnection | null>(null);
  const [loadError, setLoadError] = useState('');
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [environment, setEnvironment] = useState<'sandbox' | 'production'>('sandbox');
  const [kind, setKind] = useState<'paybill' | 'till'>(landlord.mpesaPaybill ? 'paybill' : landlord.mpesaTillNumber ? 'till' : 'paybill');
  const [consumerKey, setConsumerKey] = useState('');
  const [consumerSecret, setConsumerSecret] = useState('');
  const [passkey, setPasskey] = useState('');

  // Re-authentication (the same check as changing payout details)
  const [password, setPassword] = useState('');
  const [otp, setOtp] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [codeHint, setCodeHint] = useState('');

  const load = useCallback(async () => {
    try { setStatus(await fetchMyMpesaConnection()); setLoadError(''); } catch (e: any) { setLoadError(e?.message || 'Could not load your M-Pesa connection.'); }
  }, []);
  useEffect(() => { load(); }, [load, landlord.id]);

  const profileNumber = kind === 'till' ? landlord.mpesaTillNumber : landlord.mpesaPaybill;
  const needsCode = Boolean(landlord.twoFactorEnabled);
  const reauth = () => (needsCode ? { otp: otp.trim(), challengeId } : { confirmationPassword: password });
  const resetSecrets = () => { setConsumerKey(''); setConsumerSecret(''); setPasskey(''); setPassword(''); setOtp(''); setChallengeId(''); setCodeHint(''); };

  const sendCode = async () => {
    setError('');
    try { const r = await requestMpesaChangeCode(); setChallengeId(r.challengeId); setCodeHint(r.message); } catch (e: any) { setError(e?.message || 'Could not send the code.'); }
  };

  const run = async (fn: () => Promise<MpesaConnection>, done: string) => {
    setBusy(true); setError(''); setNotice('');
    try { setStatus(await fn()); setNotice(done); return true; } catch (e: any) { setError(e?.message || 'That did not work. Nothing was changed.'); return false; } finally { setBusy(false); }
  };

  const connect = async (e: React.FormEvent) => {
    e.preventDefault();
    const ok = await run(() => saveMyMpesaConnection(
      { environment, kind, shortcode: kind === 'till' ? '' : (profileNumber || ''), tillNumber: kind === 'till' ? (profileNumber || '') : undefined, consumerKey: consumerKey.trim(), consumerSecret: consumerSecret.trim(), passkey: passkey.trim() },
      reauth()
    ), 'Connected. Tenants can now pay by M-Pesa prompt straight into your own account.');
    if (ok) { resetSecrets(); setEditing(false); }
  };

  const copy = (v: string) => { try { navigator.clipboard?.writeText(v); } catch { /* ignore */ } };

  const connected = Boolean(status?.connected);
  const showForm = editing || (status && !status.connected);

  return (
    <div className="bg-white border border-emerald-200 rounded-2xl p-5 space-y-4 shadow-xs text-slate-900 text-xs">
      <div className="flex items-center justify-between border-b border-emerald-100 pb-3 gap-2">
        <h3 className="font-bold text-slate-900 text-sm flex items-center gap-2">
          <Smartphone className="w-4 h-4 text-emerald-600" /> Collect rent into your own Paybill / Till
        </h3>
        {status && (
          <span className={`px-2.5 py-0.5 rounded-full text-[10px] border font-bold uppercase ${connected ? 'bg-emerald-100 text-emerald-800 border-emerald-200' : 'bg-amber-50 text-amber-800 border-amber-200'}`}>
            {connected ? 'Connected' : 'Not connected'}
          </span>
        )}
      </div>

      <p className="text-slate-600 leading-relaxed">
        When a tenant pays by M-Pesa prompt, the money goes <strong>from their phone straight into your own Paybill or Till</strong>. EstateMaster never holds it.
        To do this, create an app on <span className="font-mono">developer.safaricom.co.ke</span> for your own Paybill/Till and enter its keys here.
        They are stored encrypted and are never shown again.
      </p>

      {loadError && <p className="text-rose-700 font-semibold">{loadError}</p>}

      {status?.testMode && (
        <p className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 font-semibold">
          This server is in payment TEST MODE: prompts are simulated and need no connection. Real (production) keys cannot be connected while it is on.
        </p>
      )}

      {status?.problemMessage && (
        <p className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 font-semibold flex gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" /> {status.problemMessage}
        </p>
      )}

      {connected && status && !editing && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {[
              [status.kind === 'till' ? 'Till' : 'Paybill', status.partyB],
              ['Mode', status.environment === 'production' ? 'Production (real money)' : 'Sandbox (testing, no real money)'],
              ['Consumer key', status.keyHint],
              ['Checked with Safaricom', when(status.verifiedAt)]
            ].map(([k, v]) => (
              <div key={k as string} className="bg-emerald-50/60 border border-emerald-100 rounded-lg p-2.5">
                <span className="block text-[10px] text-emerald-800 font-bold">{k}</span>
                <strong className="font-mono text-slate-900 break-words">{v}</strong>
              </div>
            ))}
          </div>

          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 space-y-2">
            <p className="font-bold text-slate-800">Automatic confirmations for payments tenants make themselves</p>
            {status.c2bRegisteredAt ? (
              <p className="text-emerald-800 font-semibold flex items-center gap-1.5"><CheckCircle className="w-4 h-4" /> On since {when(status.c2bRegisteredAt)}. Payments to your {status.kind} are matched to invoices automatically.</p>
            ) : (
              <>
                <p className="text-slate-600">Prompts already work. Turn this on as well so payments tenants make by typing your {status.kind} number and account (not by prompt) are also recorded automatically.</p>
                {!status.callbacksReady && <p className="text-amber-800 font-semibold">This server has no public address set, so this cannot be turned on yet.</p>}
                {status.c2bError && <p className="text-rose-700 font-semibold">{status.c2bError}</p>}
                <button type="button" disabled={busy || !status.callbacksReady} onClick={() => run(registerMyMpesaConfirmations, 'Automatic confirmations are on.')}
                  className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold disabled:opacity-50 cursor-pointer">
                  Turn on automatic confirmations
                </button>
              </>
            )}
            {status.urls && (
              <details className="text-slate-600">
                <summary className="cursor-pointer font-semibold">Advanced: register the addresses yourself in the Safaricom portal</summary>
                <div className="mt-2 space-y-1">
                  {([['Confirmation URL', status.urls.confirmation], ['Validation URL', status.urls.validation]] as const).map(([k, v]) => (
                    <div key={k} className="flex items-center gap-2">
                      <span className="w-32 shrink-0 font-semibold">{k}</span>
                      <code className="flex-1 break-all bg-white border border-slate-200 rounded p-1.5">{v}</code>
                      <button type="button" onClick={() => copy(v)} className="px-2 py-1 rounded bg-slate-200 hover:bg-slate-300 font-bold cursor-pointer">Copy</button>
                    </div>
                  ))}
                  <p>Keep these private: they are specific to your account.</p>
                </div>
              </details>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => { setEditing(true); setError(''); setNotice(''); setEnvironment(status.environment || 'sandbox'); setKind(status.kind || 'paybill'); }}
              className="px-4 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 font-bold cursor-pointer">Replace keys</button>
          </div>
        </div>
      )}

      {showForm && (
        <form onSubmit={connect} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <span className={label}>Mode</span>
              <div className="flex gap-2">
                {(['sandbox', 'production'] as const).map((m) => (
                  <button key={m} type="button" onClick={() => setEnvironment(m)}
                    className={`flex-1 px-3 py-2 rounded-lg border font-bold cursor-pointer ${environment === m ? 'bg-emerald-600 border-emerald-600 text-white' : 'bg-white border-slate-300 text-slate-700'}`}>
                    {m === 'sandbox' ? 'Sandbox (testing)' : 'Production (real money)'}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <span className={label}>I collect with</span>
              <div className="flex gap-2">
                {(['paybill', 'till'] as const).map((k) => (
                  <button key={k} type="button" onClick={() => setKind(k)}
                    className={`flex-1 px-3 py-2 rounded-lg border font-bold cursor-pointer ${kind === k ? 'bg-emerald-600 border-emerald-600 text-white' : 'bg-white border-slate-300 text-slate-700'}`}>
                    {k === 'paybill' ? 'Paybill' : 'Till (Buy Goods)'}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
            {profileNumber ? (
              <p>Connecting your {kind === 'till' ? 'Till' : 'Paybill'} <strong className="font-mono">{profileNumber}</strong> (from your payout details above). To use a different number, change it in payout details first.</p>
            ) : (
              <p className="text-amber-800 font-semibold">Save your {kind === 'till' ? 'Till' : 'Paybill'} number in the payout details above first. Tenants are only ever shown, and charged to, that one number.</p>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className={label}>Consumer Key</label>
              <input className={field} value={consumerKey} onChange={(e) => setConsumerKey(e.target.value)} autoComplete="off" spellCheck={false} required />
            </div>
            <div>
              <label className={label}>Consumer Secret</label>
              <input className={field} type="password" value={consumerSecret} onChange={(e) => setConsumerSecret(e.target.value)} autoComplete="new-password" required />
            </div>
            <div>
              <label className={label}>Passkey</label>
              <input className={field} type="password" value={passkey} onChange={(e) => setPasskey(e.target.value)} autoComplete="new-password" required />
            </div>
          </div>

          <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 space-y-2">
            <p className="font-bold text-amber-900 flex items-center gap-1.5"><Lock className="w-4 h-4" /> Confirm it is you</p>
            <p className="text-amber-900">Connecting a collection account decides where tenants' rent goes, so we ask again{needsCode ? ' with a code sent to your email' : ' for your password'}.</p>
            {needsCode ? (
              <div className="flex flex-wrap gap-2 items-center">
                <button type="button" onClick={sendCode} className="px-3 py-2 rounded-lg bg-white border border-amber-300 font-bold cursor-pointer">Email me a code</button>
                <input className={`${field} max-w-[10rem]`} inputMode="numeric" placeholder="6-digit code" value={otp} onChange={(e) => setOtp(e.target.value)} />
                {codeHint && <span className="text-amber-900">{codeHint}</span>}
              </div>
            ) : (
              <input className={`${field} max-w-xs`} type="password" placeholder="Your password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={busy || !profileNumber}
              className="px-5 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold disabled:opacity-50 flex items-center gap-2 cursor-pointer">
              <ShieldCheck className="w-4 h-4" /> {busy ? 'Checking with Safaricom...' : 'Check keys and connect'}
            </button>
            {connected && <button type="button" onClick={() => { setEditing(false); resetSecrets(); setError(''); }} className="px-4 py-2.5 rounded-lg border border-slate-300 bg-white font-bold cursor-pointer">Cancel</button>}
          </div>
          <p className="text-slate-500">We check the keys with Safaricom before saving anything. Your first KES 1 payment in Production confirms the Passkey too.</p>
        </form>
      )}

      {connected && !editing && (
        <details className="text-slate-600">
          <summary className="cursor-pointer font-semibold text-rose-700">Disconnect</summary>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <p className="w-full">Tenants will no longer get M-Pesa prompts for your rent until you connect again. Payments already received are not affected.</p>
            {needsCode ? (
              <>
                <button type="button" onClick={sendCode} className="px-3 py-2 rounded-lg bg-white border border-slate-300 font-bold cursor-pointer">Email me a code</button>
                <input className={`${field} max-w-[10rem]`} inputMode="numeric" placeholder="6-digit code" value={otp} onChange={(e) => setOtp(e.target.value)} />
              </>
            ) : (
              <input className={`${field} max-w-xs`} type="password" placeholder="Your password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
            )}
            <button type="button" disabled={busy} onClick={async () => { if (await run(() => disconnectMyMpesa(reauth()), 'Disconnected.')) resetSecrets(); }}
              className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-bold disabled:opacity-50 cursor-pointer">Disconnect</button>
          </div>
        </details>
      )}

      {error && <p className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-900 font-semibold flex gap-2"><AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" /> {error}</p>}
      {notice && <p className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900 font-semibold flex gap-2"><CheckCircle className="w-4 h-4 shrink-0 mt-0.5" /> {notice}</p>}
    </div>
  );
};

export default MpesaConnectionCard;

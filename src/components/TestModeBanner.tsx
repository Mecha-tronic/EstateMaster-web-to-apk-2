import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, FlaskConical } from 'lucide-react';
import { fetchServerTestMode } from '../lib/api';

/**
 * Shown only while the server runs in PAYMENT_TEST_MODE. Payments are simulated (no real money moves) but are posted
 * through the real ledger, so this banner makes sure nobody mistakes a test deployment for a live one.
 */
export const TestModeBanner: React.FC = () => {
  const [on, setOn] = useState(false);
  const [open, setOpen] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);

  // The banner sits on top of the page, so the page must start below it (otherwise it hides the menu bar and the top of every
  // screen). Its height is published as --test-banner-h; index.css uses it to push the page down.
  useEffect(() => {
    const root = document.documentElement;
    const el = barRef.current;
    if (!on || !el) { root.style.removeProperty('--test-banner-h'); return; }
    const apply = () => root.style.setProperty('--test-banner-h', `${Math.ceil(el.getBoundingClientRect().height)}px`);
    apply();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(apply) : null;
    ro?.observe(el);
    window.addEventListener('resize', apply);
    return () => { ro?.disconnect(); window.removeEventListener('resize', apply); root.style.removeProperty('--test-banner-h'); };
  }, [on]);

  useEffect(() => {
    let alive = true;
    const check = () => { fetchServerTestMode().then((v) => { if (alive) setOn(v); }); };
    check();
    window.addEventListener('focus', check);
    return () => { alive = false; window.removeEventListener('focus', check); };
  }, []);

  if (!on) return null;
  return (
    <div ref={barRef} className="fixed top-0 inset-x-0 z-[45] bg-amber-400 text-amber-950 text-[11px] font-bold shadow-md" role="status" data-testid="test-mode-banner">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open}
        className="w-full flex items-center justify-center gap-1.5 py-1 px-3 cursor-pointer">
        <FlaskConical className="w-3.5 h-3.5 shrink-0" />
        <span>TEST MODE: payments are simulated, no real money moves</span>
        <ChevronDown className={`w-3.5 h-3.5 shrink-0 transition ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="px-4 pb-2 pt-1.5 font-medium space-y-1 border-t border-amber-500/60 bg-amber-300 leading-snug">
          <p><strong>M-Pesa:</strong> press Pay as normal. No prompt is sent and the payment completes by itself in a few seconds. A phone number ending in 0000 shows a cancelled payment.</p>
          <p><strong>Bank:</strong> in Pay by bank, enter a reference that starts with TEST. TEST-2500-A1 pays KSh 2,500; TESTFULL1 pays the whole balance. Each reference works once.</p>
          <p><strong>Licence:</strong> pay the subscription by M-Pesa as normal and it activates the same way.</p>
        </div>
      )}
    </div>
  );
};

export default TestModeBanner;

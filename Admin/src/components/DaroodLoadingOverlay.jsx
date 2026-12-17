import React, { useEffect, useState } from 'react';
import { subscribeLoading, resetLoading } from '../utils/loadingManager';

const DAROOD_SHARIF = 'صلى الله عليه وآله وسلم';
const FLICKER_DELAY_MS = 120;

export default function DaroodLoadingOverlay({ visible: controlledVisible }) {
  const [activeCount, setActiveCount] = useState(0);
  const [debouncedVisible, setDebouncedVisible] = useState(false);

  useEffect(() => {
    if (typeof controlledVisible === 'boolean') return undefined;
    return subscribeLoading((count) => {
      setActiveCount(count);
    });
  }, [controlledVisible]);

  useEffect(() => {
    if (typeof controlledVisible === 'boolean') return undefined;

    if (activeCount > 0) {
      const timer = setTimeout(() => {
        setDebouncedVisible(true);
      }, FLICKER_DELAY_MS);
      return () => clearTimeout(timer);
    }

    const resetTimer = setTimeout(() => {
      setDebouncedVisible(false);
    }, 0);
    return () => clearTimeout(resetTimer);
  }, [activeCount, controlledVisible]);

  useEffect(() => {
    const handlePageShow = (event) => {
      if (event.persisted) {
        resetLoading();
      }
    };
    window.addEventListener('pageshow', handlePageShow);
    return () => window.removeEventListener('pageshow', handlePageShow);
  }, []);

  const isVisible = typeof controlledVisible === 'boolean'
    ? controlledVisible
    : (activeCount > 0 && debouncedVisible);

  return (
    <div
      className={`darood-loading-overlay ${isVisible ? 'is-visible' : ''}`}
      role="status"
      aria-live="polite"
      aria-busy={isVisible}
      aria-hidden={!isVisible}
    >
      <style>{`
        .darood-loading-overlay {
          position: fixed;
          inset: 0;
          z-index: 100000;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 20px;
          background: rgba(8, 12, 22, 0.72);
          backdrop-filter: blur(8px);
          -webkit-backdrop-filter: blur(8px);
          opacity: 0;
          visibility: hidden;
          pointer-events: none;
          transition: opacity 0.2s ease, visibility 0.2s ease;
        }

        .darood-loading-overlay.is-visible {
          opacity: 1;
          visibility: visible;
          pointer-events: auto;
        }

        .darood-loading-card {
          position: relative;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: 20px;
          max-width: min(92vw, 520px);
          padding: 32px 44px;
          border-radius: 20px;
          background: linear-gradient(145deg, rgba(15, 23, 42, 0.94), rgba(15, 23, 42, 0.86));
          border: 1px solid rgba(148, 163, 184, 0.22);
          box-shadow:
            0 24px 60px rgba(0, 0, 0, 0.45),
            0 0 40px rgba(56, 189, 248, 0.1);
          text-align: center;
        }

        .darood-spinner-ring {
          width: 42px;
          height: 42px;
          border-radius: 50%;
          border: 2.5px solid rgba(56, 189, 248, 0.18);
          border-top-color: #38bdf8;
          border-right-color: rgba(125, 211, 252, 0.75);
          animation: daroodRingSpin 0.95s linear infinite;
          flex-shrink: 0;
        }

        .darood-arabic-text {
          margin: 0;
          direction: rtl;
          unicode-bidi: isolate;
          font-family: 'Amiri', 'Noto Naskh Arabic', 'Scheherazade New', 'Traditional Arabic', 'Geeza Pro', serif;
          font-size: clamp(1.65rem, 4.2vw, 2.45rem);
          font-weight: 700;
          line-height: 1.85;
          letter-spacing: 0;
          color: #f8fafc;
          text-shadow: 0 2px 14px rgba(56, 189, 248, 0.18);
          user-select: none;
          white-space: nowrap;
        }

        @keyframes daroodRingSpin {
          from {
            transform: rotate(0deg);
          }
          to {
            transform: rotate(360deg);
          }
        }

        @media (max-width: 480px) {
          .darood-loading-card {
            padding: 26px 24px;
            gap: 16px;
            border-radius: 16px;
          }

          .darood-spinner-ring {
            width: 36px;
            height: 36px;
          }

          .darood-arabic-text {
            font-size: clamp(1.35rem, 5.8vw, 1.85rem);
            white-space: normal;
          }
        }
      `}</style>

      <div className="darood-loading-card">
        <div className="darood-spinner-ring" aria-hidden="true" />
        <p className="darood-arabic-text" dir="rtl" lang="ar">
          {DAROOD_SHARIF}
        </p>
      </div>
    </div>
  );
}

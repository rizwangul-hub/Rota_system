import React, { useEffect, useState } from 'react';

const TAKBEER = 'اللہ اکبر';
const VISIBLE_MS = 900;
const EDGE_PX = 48;

/** Shows a small, brief "اللہ اکبر" beside the pointer on every click. Never blocks the click itself. */
export default function ClickTakbeer() {
  const [mark, setMark] = useState(null);

  useEffect(() => {
    let timer;
    const handleClick = (event) => {
      // Keyboard and scripted clicks have no pointer position
      if (event.detail === 0) return;
      clearTimeout(timer);
      setMark({
        id: event.timeStamp,
        x: Math.min(Math.max(event.clientX, EDGE_PX), window.innerWidth - EDGE_PX),
        y: event.clientY,
        below: event.clientY < EDGE_PX
      });
      timer = setTimeout(() => setMark(null), VISIBLE_MS);
    };
    document.addEventListener('click', handleClick, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('click', handleClick, true);
    };
  }, []);

  if (!mark) return null;

  return (
    <span
      key={mark.id}
      className={`click-takbeer${mark.below ? ' is-below' : ''}`}
      style={{ left: mark.x, top: mark.y, animationDuration: `${VISIBLE_MS}ms` }}
      lang="ur"
      dir="rtl"
      aria-hidden="true"
    >
      {TAKBEER}
    </span>
  );
}

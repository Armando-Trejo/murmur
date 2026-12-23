import { useEffect, useRef, useState } from "react";
/** Only overflowed, visible titles move. The complete text remains accessible. */
export function MarqueeTitle({ text }: { text: string }) {
  const root = useRef<HTMLSpanElement>(null);
  const [distance, setDistance] = useState(0);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const el=root.current!;
    // While it moves, the text carries 18 px of padding so its last letters clear the faded edge.
    const measure=()=>{const span=el.firstElementChild as HTMLElement;const over=span.scrollWidth-parseFloat(getComputedStyle(span).paddingRight||"0")-el.clientWidth;setDistance(over>1?over+18:0);};
    const resize=new ResizeObserver(measure);resize.observe(el);measure();
    const observer=new IntersectionObserver(([entry])=>setVisible(entry.isIntersecting));observer.observe(el);
    return ()=>{resize.disconnect();observer.disconnect()};
  },[text]);
  return <span ref={root} className={"marquee-title"+(distance>1?" marquee-long":"")+(distance>1&&visible?" marquee-active":"")} style={{"--marquee-distance":`-${distance}px`,"--marquee-duration":`${Math.max(7,distance/28+4)}s`} as React.CSSProperties}><span>{text}</span></span>;
}

import { useEffect, useState } from "react";
import { isNative } from "../native";
import { checkForUpdate, knownUpdate, type Release } from "./updates";

export type News = "update" | "edition";

const OFFERED = "murmur.updateOffered";
const SEEN = "murmur.news";
/** A version that was offered and not installed is offered again the next day; meanwhile its card stays on Inicio. */
export const OFFER_AGAIN_MS = 20 * 60 * 60 * 1000;
/** What the installed version brings waits this long for GitHub, in case there is a newer one to offer first. */
const ANSWER_MS = 2_500;
/** Known later than this, the person is already on something else: the card on Inicio tells it. */
const ENTERING_MS = 10_000;
/** The links that open MURMUR (a JAM, a song) place their own sheet first. */
const SETTLE_MS = 700;

/** What there is to tell on entering, one thing at a time: a newer version first, otherwise what this one brings. */
export function newsToTell(release: Release | undefined, edition: string, now = Date.now()): News | undefined {
  try {
    if (release) {
      const [version, at] = (localStorage.getItem(OFFERED) ?? "").split("@");
      const since = now - Number(at);
      if (version !== release.version || !(since >= 0 && since < OFFER_AGAIN_MS)) return "update";
    }
    return localStorage.getItem(SEEN) === edition ? undefined : "edition";
  } catch {
    return undefined;
  }
}

/** Noted when it is shown, not when it is closed: whichever way it goes, it was told. */
export function newsTold(news: News, edition: string, release?: Release, now = Date.now()) {
  try {
    if (news === "edition") localStorage.setItem(SEEN, edition);
    else if (release) localStorage.setItem(OFFERED, `${release.version}@${now}`);
  } catch { /* Without storage it is told again the next time. */ }
}

/**
 * Tells what is new as soon as the person enters, by opening MURMUR or by coming back to it. One thing per visit, and
 * only while `free`: nothing else open, and nobody searching or driving.
 */
export function useEntryNews(edition: string, free: boolean, tell: (news: News) => void) {
  const [due, setDue] = useState(false);
  useEffect(() => {
    let leave = () => {};
    const enter = () => {
      leave();
      if (document.visibilityState === "hidden") return;
      let entering = true;
      const look = () => {
        if (!entering || !newsToTell(knownUpdate(), edition)) return;
        entering = false;
        setDue(true);
      };
      if (newsToTell(knownUpdate(), edition) === "update") look();
      void (isNative ? checkForUpdate() : Promise.resolve()).then(look);
      const answer = setTimeout(look, ANSWER_MS);
      const settled = setTimeout(() => { entering = false; }, ENTERING_MS);
      leave = () => { entering = false; clearTimeout(answer); clearTimeout(settled); };
    };
    enter();
    document.addEventListener("visibilitychange", enter);
    return () => { leave(); document.removeEventListener("visibilitychange", enter); };
  }, []);
  useEffect(() => {
    if (!due || !free) return;
    const timer = setTimeout(() => {
      setDue(false);
      const release = knownUpdate();
      const news = newsToTell(release, edition);
      if (!news) return;
      newsTold(news, edition, release);
      tell(news);
    }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [due, free]);
}

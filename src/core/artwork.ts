type Artwork = {
  artworkUrl?: string;
  videoId?: string;
  /** The user's own image wins over every provider cover. */
  customArtwork?: string;
};

const googleCover = /^https:\/\/(?:lh3\.googleusercontent\.com|yt3\.googleusercontent\.com|yt3\.ggpht\.com)\//;
const googleSize = /=(?:w\d+-h\d+|s\d+)[^/?#]*$/;
const videoFrame = /^https:\/\/(?:i\d?\.ytimg\.com|img\.youtube\.com)\//;
/** The same video frames under another name of YouTube's. The browser may still bring both down one connection. */
const SPARE = "https://img.youtube.com/";
/** Spotify album art: 64, 300 and 640 px variants share one id (…4851, …1e02, …b273). */
const spotifyArt = /^(https:\/\/i\.scdn\.co\/image\/ab67616d0000)(?:4851|1e02|b273)/;

/**
 * Rewrites a provider thumbnail URL to the requested square size when its CDN supports it.
 * Rows ask for ~300 px (sharp at 3× for a 44–96 px thumbnail), cards ~544, the player 1200:
 * a 1 000-song list no longer downloads 640 px covers for 44 px squares.
 */
export function sizedArtwork(url: string, size: number): string {
  if (googleCover.test(url) && googleSize.test(url))
    return url.replace(googleSize, `=w${size}-h${size}-l90-rj`);
  if (spotifyArt.test(url)) return url.replace(spotifyArt, size > 320 ? "$1b273" : "$11e02");
  return url;
}

/** 4:3 YouTube frames (hq/sd/default) carry black bars above and below the 16:9 picture. */
export function isLetterboxed(url: string): boolean {
  return videoFrame.test(url) && /\/(?:hq|sd|)default(?:_live)?\.jpg/.test(url);
}

export function artworkFor(item?: Artwork): string | undefined {
  return artworkOptions(item)[0];
}

/**
 * Ordered candidates for one cover, sharpest first. Each later entry is a fallback for a failed or
 * missing image, so a broken album cover still falls back to the video frame.
 */
export type ArtworkSize = "small" | "medium" | "large";

export function artworkOptions(item?: Artwork, large: boolean | ArtworkSize = false): string[] {
  const tier: ArtworkSize = large === true ? "large" : large === false ? "medium" : large;
  const original = item?.artworkUrl;
  const safe = original && /^(https:\/\/|data:image\/)/.test(original) ? original : undefined;
  const id = item?.videoId && /^[\w-]{11}$/.test(item.videoId) ? item.videoId : undefined;
  const size = tier === "large" ? 1200 : tier === "medium" ? 544 : 300;
  // Cards asked for by name get the 720p frame; mqdefault (320 px) looks soft on them.
  const sharp = large === "medium";
  large = tier === "large";
  const custom = item?.customArtwork && /^data:image\/(?:jpeg|png|webp);base64,/.test(item.customArtwork) ? item.customArtwork : undefined;
  if (custom) return [custom, ...artworkOptions({ artworkUrl: item?.artworkUrl, videoId: item?.videoId }, tier)];
  const frames = id
    ? large
      ? [`https://i.ytimg.com/vi/${id}/maxresdefault.jpg`, `https://i.ytimg.com/vi/${id}/hq720.jpg`,
        `https://i.ytimg.com/vi/${id}/hqdefault.jpg`]
      : [...(sharp ? [`https://i.ytimg.com/vi/${id}/hq720.jpg`] : []),
        `https://i.ytimg.com/vi/${id}/mqdefault.jpg`, `https://i.ytimg.com/vi/${id}/hqdefault.jpg`]
    : [];
  if (!safe) return frames;
  if (videoFrame.test(safe)) return [...new Set([...frames, safe])];
  return [...new Set([sizedArtwork(safe, size), safe, ...frames])];
}

/**
 * Every way to show one cover: the size asked for, then the other sizes, which without a signal may be the ones
 * the phone already has, and last the small video frame under its other name.
 */
export function coverSources(item?: Artwork, size: ArtworkSize = "medium"): string[] {
  const sizes: ArtworkSize[] = [size, "medium", "small", "large"];
  const all = sizes.flatMap((each) => artworkOptions(item, each));
  const spare = all.filter((url) => url.endsWith("/mqdefault.jpg")).map((url) => url.replace("https://i.ytimg.com/", SPARE));
  return [...new Set([...all, ...spare])];
}

/** YouTube answers a missing maxres frame with a tiny grey picture instead of an error. */
export function isMissingFrame(url: string, width: number): boolean {
  return /i\.ytimg\.com\/vi\/.+\/(?:maxres|hq720)/.test(url) && width < 480;
}

/** Brings the first picture of the list that really is one, and says which. */
export async function bringPicture(urls: string[]): Promise<string | undefined> {
  for (const url of urls) {
    const found = await new Promise<boolean>((resolve) => {
      const image = new Image();
      image.referrerPolicy = "no-referrer";
      image.onload = () => resolve(!isMissingFrame(url, image.naturalWidth));
      image.onerror = () => resolve(false);
      image.src = url;
    });
    if (found) return url;
  }
  return undefined;
}

/** How long a picture in sight may take before another copy of it is asked for. */
export const LATE_MS = 4000;
/** And how long that copy has before one more is, the last. */
export const NEXT_MS = 2000;

/**
 * What is asked for just as the signal comes back may hang for minutes without failing, and what is asked of the
 * same server tends to wait with it. When a picture in sight is that late, its other name is tried, and soon after,
 * its next size: the first to come is shown. If the whole network is still waiting nothing comes, and the square goes
 * on showing its drawing. The late one is not called off: on a slow network it is still on its way.
 * Returns how to stop.
 */
export function standIn(image: HTMLImageElement, others: string[], show: (url: string) => void): () => void {
  const copies = [...new Set([...others.filter((other) => other.startsWith(SPARE)), ...others])].slice(0, 2);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let over = false;
  const stop = () => {
    over = true;
    clearTimeout(timer);
    sight.disconnect();
    image.removeEventListener("load", stop);
  };
  const late = () => {
    sight.disconnect();
    void bringPicture(copies.splice(0, 1)).then((url) => {
      if (!url || over) return;
      stop();
      show(url);
    });
    if (copies.length) timer = setTimeout(late, NEXT_MS);
  };
  const sight = new IntersectionObserver((entries) => {
    clearTimeout(timer);
    if (entries.at(-1)!.isIntersecting) timer = setTimeout(late, LATE_MS);
  });
  image.addEventListener("load", stop);
  if (!image.complete && copies.length) sight.observe(image);
  return stop;
}

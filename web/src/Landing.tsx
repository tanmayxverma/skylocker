import { useEffect, useRef, useState } from "react";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { SplitText } from "gsap/SplitText";
import { useGSAP } from "@gsap/react";
import Lenis from "lenis";
import "lenis/dist/lenis.css";
import { RollText } from "./ui/RollText";
import { GITHUB_REPO_URL, GitHubIcon } from "./ui/GitHubLink";
import { CLOUD_ENABLED, SUPPORT_UPI_ID, SUPPORT_UPI_URL } from "./config.ts";

gsap.registerPlugin(ScrollTrigger, SplitText, useGSAP);

interface LandingProps {
  onOpenLogin: () => void;
  onOpenLegal: (doc: "privacy" | "terms") => void;
}

const FOUR_POINT_STAR = (
  <svg
    viewBox="0 0 24 24"
    fill="currentColor"
    className="h-5 w-5 shrink-0"
    aria-hidden="true"
  >
    <path d="M12 0L14.8 9.2L24 12L14.8 14.8L12 24L9.2 14.8L0 12L9.2 9.2L12 0Z" />
  </svg>
);

const BRICK_ROW_1 = [
  { label: "Photos", bg: "bg-[#0A66F5] text-[#F2F2F2]" },
  { label: "Invoices.pdf", bg: "bg-[#CFC6FF] text-[#0B0B0B]" },
  { label: "Backups", bg: "bg-[#FF7DA8] text-[#0B0B0B]" },
  { label: "Archive.zip", bg: "bg-[#FF8A2A] text-[#0B0B0B]" },
  { label: "Notes", bg: "bg-[#FFD59A] text-[#0B0B0B]" },
];

const BRICK_ROW_2 = [
  { label: "Demo.mp4", bg: "bg-[#FFD59A] text-[#0B0B0B]" },
  { label: "Projects", bg: "bg-[#0A66F5] text-[#F2F2F2]" },
  { label: "Audio", bg: "bg-[#FF7DA8] text-[#0B0B0B]" },
  { label: "Design.fig", bg: "bg-[#CFC6FF] text-[#0B0B0B]" },
  { label: "Receipts", bg: "bg-[#FF8A2A] text-[#0B0B0B]" },
];

const BRICK_ROW_3 = [
  { label: "Shared link", bg: "bg-[#FF7DA8] text-[#0B0B0B]" },
  { label: "Trash", bg: "bg-[#161616] text-[#F2F2F2] border border-[#2A2A2A]" },
  { label: "Password lock", bg: "bg-[#0A66F5] text-[#F2F2F2]" },
  { label: "SkyLocker Drive", bg: "bg-[#FFD59A] text-[#0B0B0B]" },
  { label: "Vault", bg: "bg-[#CFC6FF] text-[#0B0B0B]" },
];

const MOCK_FILES = [
  { name: "trip-photos.zip", size: "148 MB", date: "Today", kind: "Archive", color: "#FF8A2A" },
  { name: "product-demo.mp4", size: "312 MB", date: "Yesterday", kind: "Video", color: "#FF7DA8" },
  { name: "lease-signed.pdf", size: "2.4 MB", date: "Dec 20", kind: "Document", color: "#CFC6FF" },
  { name: "studio-cover.jpg", size: "4.1 MB", date: "Dec 18", kind: "Image", color: "#0A66F5" },
];

const ROTATING_WORDS = ["photos", "videos", "notes", "backups"];
const WORDMARK_LETTERS = Array.from("SkyLocker");

function renderBrickRow(
  items: { label: string; bg: string }[],
  rowClass: string
) {
  // Duplicate items twice so the horizontal marquee loops seamlessly.
  const loopItems = [...items, ...items];
  return (
    <div className="overflow-hidden">
      <div className={`${rowClass} flex items-center gap-3 sm:gap-4 w-max will-change-transform`}>
        {loopItems.map((brick, idx) => (
          <div
            key={`${brick.label}-${idx}`}
            aria-hidden={idx >= items.length ? true : undefined}
            className={`flex items-center gap-2.5 rounded-[18px] px-5 sm:px-7 py-3.5 sm:py-4 text-sm sm:text-lg font-display font-semibold whitespace-nowrap shrink-0 ${brick.bg}`}
          >
            {FOUR_POINT_STAR}
            <span>{brick.label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function Landing({ onOpenLogin, onOpenLegal }: LandingProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [wordIndex, setWordIndex] = useState(0);
  const [showUpi, setShowUpi] = useState(false);
  const [upiCopied, setUpiCopied] = useState(false);

  async function handleCopyUpi() {
    try {
      await navigator.clipboard.writeText(SUPPORT_UPI_ID);
      setUpiCopied(true);
      window.setTimeout(() => setUpiCopied(false), 2000);
    } catch {
      // Fallback ignored if clipboard permission denied; ID is visible to copy manually.
    }
  }

  // Subtle rotating word in hero subtitle every 2.5s (respects reduced motion).
  useEffect(() => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce) return;
    const id = window.setInterval(() => {
      setWordIndex((prev) => (prev + 1) % ROTATING_WORDS.length);
    }, 2500);
    return () => window.clearInterval(id);
  }, []);

  // Lenis smooth scrolling — Landing page only, synced to GSAP ticker, destroyed on unmount.
  useEffect(() => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce) return;

    const lenis = new Lenis({
      autoRaf: false,
      respectReducedMotion: true,
      anchors: true,
    });

    lenis.on("scroll", ScrollTrigger.update);

    const onTick = (time: number) => {
      lenis.raf(time * 1000);
    };

    gsap.ticker.add(onTick);
    gsap.ticker.lagSmoothing(0);

    return () => {
      gsap.ticker.remove(onTick);
      lenis.destroy();
    };
  }, []);

  // GSAP entrance + scroll animations scoped to the landing page.
  useGSAP(
    () => {
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (reduce) return;

      const mm = gsap.matchMedia();

      // Hero headline line-by-line reveal with SplitText (keeps aria-label intact).
      const heroTitle = rootRef.current?.querySelector(".sl-hero-title");
      let heroSplit: SplitText | null = null;
      if (heroTitle) {
        heroSplit = SplitText.create(heroTitle, {
          type: "lines",
          mask: "lines",
          linesClass: "sl-split-line",
        });
        gsap.from(heroSplit.lines, {
          yPercent: 110,
          opacity: 0,
          duration: 0.85,
          stagger: 0.1,
          ease: "power4.out",
          clearProps: "transform,opacity",
        });
      }

      gsap.from(".sl-hero-sub, .sl-hero-ctas", {
        y: 22,
        opacity: 0,
        duration: 0.75,
        stagger: 0.08,
        delay: 0.2,
        ease: "power4.out",
        clearProps: "transform,opacity",
      });

      // Sample Drive window frame rises on load and tilts flat on scroll.
      gsap.fromTo(
        ".sl-hero-preview",
        { y: 48, opacity: 0 },
        {
          y: 0,
          opacity: 1,
          duration: 0.9,
          delay: 0.35,
          ease: "power4.out",
        }
      );

      gsap.fromTo(
        ".sl-hero-preview-inner",
        { rotateX: 12, scale: 0.96, transformPerspective: 1100 },
        {
          rotateX: 0,
          scale: 1,
          ease: "none",
          scrollTrigger: {
            trigger: ".sl-hero-preview",
            start: "top 92%",
            end: "center 55%",
            scrub: 0.6,
          },
        }
      );

      // Section headings reveal from behind a mask on scroll.
      gsap.utils.toArray<HTMLElement>(".sl-section-heading").forEach((heading) => {
        gsap.from(heading, {
          yPercent: 100,
          opacity: 0,
          duration: 0.8,
          ease: "power4.out",
          clearProps: "transform,opacity",
          scrollTrigger: {
            trigger: heading,
            start: "top 88%",
            once: true,
          },
        });
      });

      // Desktop-only enhanced motion (no pinning on phones).
      mm.add("(min-width: 768px) and (pointer: fine)", () => {
        // Subtle card lift on scroll inside "Two ways to store".
        gsap.from(".sl-store-card", {
          y: 44,
          opacity: 0,
          duration: 0.8,
          stagger: 0.14,
          ease: "power4.out",
          clearProps: "transform,opacity",
          scrollTrigger: {
            trigger: "#how-it-works",
            start: "top 80%",
            once: true,
          },
        });

        // Subtle pointer-follow magnetic feel on primary landing CTAs.
        const magnets = gsap.utils.toArray<HTMLElement>(".sl-magnetic");
        const cleanups: Array<() => void> = [];
        magnets.forEach((el) => {
          const xTo = gsap.quickTo(el, "x", { duration: 0.35, ease: "power3.out" });
          const yTo = gsap.quickTo(el, "y", { duration: 0.35, ease: "power3.out" });

          const onMove = (e: MouseEvent) => {
            const rect = el.getBoundingClientRect();
            const dx = (e.clientX - (rect.left + rect.width / 2)) * 0.16;
            const dy = (e.clientY - (rect.top + rect.height / 2)) * 0.16;
            xTo(Math.max(-10, Math.min(10, dx)));
            yTo(Math.max(-8, Math.min(8, dy)));
          };
          const onLeave = () => {
            xTo(0);
            yTo(0);
          };

          el.addEventListener("mousemove", onMove);
          el.addEventListener("mouseleave", onLeave);
          cleanups.push(() => {
            el.removeEventListener("mousemove", onMove);
            el.removeEventListener("mouseleave", onLeave);
          });
        });

        // Subtle tilt-on-pointer for the two gradient storage cards.
        const cards = gsap.utils.toArray<HTMLElement>(".sl-store-card");
        cards.forEach((card) => {
          const rxTo = gsap.quickTo(card, "rotateX", { duration: 0.4, ease: "power3.out" });
          const ryTo = gsap.quickTo(card, "rotateY", { duration: 0.4, ease: "power3.out" });
          gsap.set(card, { transformPerspective: 1000 });

          const onMove = (e: MouseEvent) => {
            const rect = card.getBoundingClientRect();
            const px = (e.clientX - rect.left) / rect.width - 0.5;
            const py = (e.clientY - rect.top) / rect.height - 0.5;
            rxTo(-py * 4);
            ryTo(px * 4);
          };
          const onLeave = () => {
            rxTo(0);
            ryTo(0);
          };

          card.addEventListener("mousemove", onMove);
          card.addEventListener("mouseleave", onLeave);
          cleanups.push(() => {
            card.removeEventListener("mousemove", onMove);
            card.removeEventListener("mouseleave", onLeave);
          });
        });

        return () => {
          cleanups.forEach((fn) => fn());
        };
      });

      // Endless rolling brick rows, alternating directions, paused when off screen.
      const rowTweens: gsap.core.Tween[] = [];
      const rowConfigs = [
        { selector: ".sl-marquee-1", from: 0, to: -50, duration: 28 },
        { selector: ".sl-marquee-2", from: -50, to: 0, duration: 32 },
        { selector: ".sl-marquee-3", from: 0, to: -50, duration: 26 },
      ];
      rowConfigs.forEach(({ selector, from, to, duration }) => {
        const tween = gsap.fromTo(
          selector,
          { xPercent: from },
          {
            xPercent: to,
            duration,
            ease: "none",
            repeat: -1,
            paused: true,
          }
        );
        rowTweens.push(tween);
      });

      ScrollTrigger.create({
        trigger: ".sl-marquee-section",
        start: "top bottom",
        end: "bottom top",
        onEnter: () => rowTweens.forEach((t) => t.play()),
        onEnterBack: () => rowTweens.forEach((t) => t.play()),
        onLeave: () => rowTweens.forEach((t) => t.pause()),
        onLeaveBack: () => rowTweens.forEach((t) => t.pause()),
      });

      // Security locker dial turns with scroll.
      gsap.to(".sl-locker-dial", {
        rotate: 180,
        ease: "none",
        scrollTrigger: {
          trigger: "#security",
          start: "top 85%",
          end: "bottom 35%",
          scrub: 0.5,
        },
      });

      // Footer giant wordmark rises letter by letter.
      gsap.from(".sl-wordmark-letter", {
        yPercent: 105,
        opacity: 0,
        duration: 0.75,
        stagger: 0.045,
        ease: "power4.out",
        clearProps: "transform,opacity",
        scrollTrigger: {
          trigger: ".sl-footer",
          start: "top 85%",
          once: true,
        },
      });

      return () => {
        heroSplit?.revert();
        mm.revert();
      };
    },
    { scope: rootRef }
  );

  return (
    <div
      ref={rootRef}
      className="min-h-screen bg-[#0B0B0B] text-[#F2F2F2] px-3 sm:px-6 py-4 space-y-6 sm:space-y-8 overflow-x-clip"
    >
      {/* 1. Floating pill nav */}
      <header className="sticky top-4 z-40 flex justify-center pointer-events-none">
        <nav
          aria-label="Primary"
          className="pointer-events-auto flex items-center gap-1 sm:gap-2 rounded-full bg-[#161616]/90 backdrop-blur-md border border-[#2A2A2A] px-2.5 sm:px-3 py-2 shadow-2xl max-w-full"
        >
          <a
            href="#top"
            className="flex items-center gap-2 pl-1.5 pr-2 sm:pr-3 text-[#F2F2F2] font-display font-semibold tracking-tight text-sm sm:text-base whitespace-nowrap"
          >
            <span
              className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-[#0A66F5] text-[#F2F2F2]"
              aria-hidden="true"
            >
              <svg viewBox="0 0 24 24" fill="currentColor" className="h-3.5 w-3.5">
                <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
              </svg>
            </span>
            <span>SkyLocker</span>
          </a>
          <a
            href="#how-it-works"
            className="hidden sm:inline-flex rounded-full px-3 py-1.5 text-sm font-medium text-[#9A9A9A] hover:text-[#F2F2F2] transition-colors whitespace-nowrap"
          >
            <RollText>How it works</RollText>
          </a>
          <a
            href="#security"
            className="hidden sm:inline-flex rounded-full px-3 py-1.5 text-sm font-medium text-[#9A9A9A] hover:text-[#F2F2F2] transition-colors whitespace-nowrap"
          >
            <RollText>Security</RollText>
          </a>
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="SkyLocker on GitHub"
            title="Open source on GitHub"
            className="hidden sm:inline-flex items-center justify-center rounded-full p-2 text-[#9A9A9A] hover:text-[#F2F2F2] hover:bg-[#242424] transition-colors"
          >
            <GitHubIcon className="h-4 w-4" />
          </a>
          <button
            type="button"
            onClick={onOpenLogin}
            className="rounded-full bg-[#F2F2F2] text-[#0B0B0B] px-4 py-1.5 text-sm font-medium hover:bg-[#CFC6FF] transition-colors whitespace-nowrap cursor-pointer"
          >
            <RollText>Sign in</RollText>
          </button>
        </nav>
      </header>

      <main id="top" className="max-w-[1360px] mx-auto space-y-6 sm:space-y-8">
        {/* 2. Hero gradient panel */}
        <section className="relative rounded-[28px] sm:rounded-[40px] sl-hero-gradient overflow-hidden px-5 sm:px-10 md:px-14 pt-14 sm:pt-20 pb-8 sm:pb-14">
          <div
            className="sl-drift-layer sl-hero-glow absolute -inset-10 pointer-events-none opacity-80"
            aria-hidden="true"
          />
          <div className="sl-grain absolute inset-0 pointer-events-none opacity-80" aria-hidden="true" />
          <div className="relative z-10 max-w-5xl mx-auto text-center space-y-6">
            <h1
              className="sl-hero-title font-display font-semibold text-[#F2F2F2] leading-[0.98] tracking-[-0.04em]"
              style={{ fontSize: "clamp(38px, 7.6vw, 108px)" }}
              aria-label="The Cloud Storage That’s actually free."
            >
              The Cloud Storage
              <br />
              That&rsquo;s actually free.
            </h1>
            <p className="sl-hero-sub text-base sm:text-xl text-[#F2F2F2]/90 max-w-xl mx-auto font-normal leading-relaxed">
              Upload, preview and share{" "}
              <span className="inline-block min-w-[4.5ch] font-semibold text-[#F2F2F2] border-b border-[#F2F2F2]/40">
                {ROTATING_WORDS[wordIndex]}
              </span>
              , stored on Telegram.
            </p>
            <div className="sl-hero-ctas flex flex-wrap items-center justify-center gap-3 pt-2">
              <button
                type="button"
                onClick={onOpenLogin}
                className="sl-magnetic rounded-[14px] bg-[#0B0B0B] text-[#F2F2F2] px-6 py-3.5 text-sm sm:text-base font-medium hover:bg-[#161616] transition-colors cursor-pointer"
              >
                <RollText>Open your locker</RollText>
              </button>
              <a
                href="#how-it-works"
                className="sl-magnetic rounded-[14px] bg-[#F2F2F2]/90 text-[#0B0B0B] px-6 py-3.5 text-sm sm:text-base font-medium hover:bg-[#F2F2F2] transition-colors"
              >
                <RollText>See how it works</RollText>
              </a>
            </div>
          </div>

          {/* Drive preview window frame (sample dummy files) */}
          <div className="sl-hero-preview relative z-10 mt-12 sm:mt-16 max-w-5xl mx-auto">
            <div className="sl-hero-preview-inner rounded-[24px] bg-[#0B0B0B]/95 border border-[#2A2A2A] shadow-2xl overflow-hidden will-change-transform">
              {/* Window chrome */}
              <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-[#2A2A2A] bg-[#161616]">
                <div className="flex items-center gap-1.5 shrink-0" aria-hidden="true">
                  <span className="h-2.5 w-2.5 rounded-full bg-[#FF5C5C]/80" />
                  <span className="h-2.5 w-2.5 rounded-full bg-[#FFB020]/80" />
                  <span className="h-2.5 w-2.5 rounded-full bg-[#0A66F5]/80" />
                </div>
                <span className="min-w-0 text-xs text-[#9A9A9A] truncate">
                  SkyLocker — Sample Drive preview
                </span>
                <span className="hidden sm:inline-block w-10 shrink-0" aria-hidden="true" />
              </div>

              {/* Inner mock layout */}
              <div className="grid grid-cols-1 md:grid-cols-[200px_1fr] min-h-[300px]">
                {/* Sidebar */}
                <aside className="hidden md:flex flex-col justify-between p-4 border-r border-[#2A2A2A] bg-[#111111]">
                  <div className="space-y-1 text-sm">
                    <div className="rounded-[10px] bg-[#1E1E1E] text-[#F2F2F2] px-3 py-2 font-medium">
                      All files
                    </div>
                    <div className="rounded-[10px] text-[#9A9A9A] px-3 py-2">
                      Photos
                    </div>
                    <div className="rounded-[10px] text-[#9A9A9A] px-3 py-2">
                      Documents
                    </div>
                    <div className="rounded-[10px] text-[#9A9A9A] px-3 py-2">
                      Trash
                    </div>
                  </div>
                  <div className="space-y-2 pt-4 border-t border-[#2A2A2A]">
                    <div className="flex justify-between text-xs text-[#9A9A9A]">
                      <span>Storage</span>
                      <span className="text-[#F2F2F2]">466 MB</span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-[#2A2A2A] overflow-hidden">
                      <div className="h-full w-[18%] bg-[#0A66F5] rounded-full" />
                    </div>
                  </div>
                </aside>

                {/* Main area */}
                <div className="p-4 sm:p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="rounded-[12px] bg-[#161616] border border-[#2A2A2A] px-3 py-2 text-xs text-[#9A9A9A] flex-1 min-w-[160px] max-w-xs">
                      Search files...
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="rounded-[12px] bg-[#161616] border border-[#2A2A2A] px-3 py-2 text-xs text-[#9A9A9A]">
                        Grid
                      </span>
                      <span className="rounded-[12px] bg-[#0A66F5] text-[#F2F2F2] px-3.5 py-2 text-xs font-medium">
                        Upload
                      </span>
                    </div>
                  </div>

                  <div className="divide-y divide-[#2A2A2A] rounded-[16px] border border-[#2A2A2A] bg-[#161616] overflow-hidden">
                    {MOCK_FILES.map((file) => (
                      <div
                        key={file.name}
                        className="px-4 py-3 flex items-center justify-between gap-3 text-sm"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <span
                            className="h-8 w-8 rounded-[10px] shrink-0"
                            style={{ backgroundColor: file.color }}
                            aria-hidden="true"
                          />
                          <div className="min-w-0">
                            <p className="font-medium text-[#F2F2F2] truncate">{file.name}</p>
                            <p className="text-xs text-[#9A9A9A]">{file.kind}</p>
                          </div>
                        </div>
                        <div className="flex items-center gap-4 shrink-0 text-xs text-[#9A9A9A]">
                          <span className="hidden sm:inline">{file.date}</span>
                          <span className="text-[#F2F2F2] tabular-nums">{file.size}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* 3. Two ways to store */}
        <section id="how-it-works" className="scroll-mt-24 space-y-5">
          <div className="px-2 overflow-hidden">
            <h2 className="sl-section-heading font-display font-semibold text-3xl sm:text-5xl text-[#F2F2F2]">
              Two ways to store
            </h2>
          </div>
          <div className="grid gap-5 md:grid-cols-2">
            <article className="sl-store-card relative rounded-[24px] sl-card-cloud text-[#0B0B0B] p-7 sm:p-10 min-h-[280px] sm:min-h-[340px] flex flex-col justify-between overflow-hidden will-change-transform">
              <div className="sl-grain absolute inset-0 pointer-events-none opacity-25" aria-hidden="true" />
              <div className="relative z-10 space-y-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h3 className="font-display font-semibold text-3xl sm:text-4xl text-[#0B0B0B]">
                    Email
                  </h3>
                  {!CLOUD_ENABLED ? (
                    <span className="rounded-full bg-[#0B0B0B]/85 text-[#FFD59A] px-3 py-1 text-[11px] font-semibold">
                      Under development
                    </span>
                  ) : null}
                </div>
                <p className="text-base sm:text-lg text-[#0B0B0B]/85 max-w-md leading-relaxed">
                  {CLOUD_ENABLED
                    ? "Free email sign-up with OTP verification. Share links with passwords and limits."
                    : "Email login and share links with passwords and limits. Coming soon."}
                </p>
              </div>
              <div className="relative z-10 pt-8 flex flex-wrap items-center justify-between gap-3">
                <span className="text-sm font-medium text-[#0B0B0B]/75">
                  {CLOUD_ENABLED
                    ? "No Telegram account needed"
                    : "No Telegram account needed — coming soon"}
                </span>
                {CLOUD_ENABLED ? (
                  <button
                    type="button"
                    onClick={onOpenLogin}
                    className="rounded-[14px] bg-[#0B0B0B] text-[#F2F2F2] px-5 py-2.5 text-sm font-medium hover:bg-[#161616] transition-colors cursor-pointer"
                  >
                    <RollText>Sign in</RollText>
                  </button>
                ) : (
                  <span className="rounded-[14px] bg-[#0B0B0B]/20 text-[#0B0B0B] px-4 py-2 text-xs font-semibold">
                    Under development
                  </span>
                )}
              </div>
            </article>

            <article className="sl-store-card relative rounded-[24px] sl-card-personal text-[#0B0B0B] p-7 sm:p-10 min-h-[280px] sm:min-h-[340px] flex flex-col justify-between overflow-hidden will-change-transform">
              <div className="sl-grain absolute inset-0 pointer-events-none opacity-25" aria-hidden="true" />
              <div className="relative z-10 space-y-3">
                <h3 className="font-display font-semibold text-3xl sm:text-4xl text-[#0B0B0B]">
                  Self Host
                </h3>
                <p className="text-base sm:text-lg text-[#0B0B0B]/85 max-w-md leading-relaxed">
                  Files go to a private SkyLocker Drive channel, straight from your browser.
                </p>
              </div>
              <div className="relative z-10 pt-8 flex flex-wrap items-center justify-between gap-3">
                <span className="text-sm font-medium text-[#0B0B0B]/75">
                  Optional Vault passphrase
                </span>
                <button
                  type="button"
                  onClick={onOpenLogin}
                  className="rounded-[14px] bg-[#0B0B0B] text-[#F2F2F2] px-5 py-2.5 text-sm font-medium hover:bg-[#161616] transition-colors cursor-pointer"
                >
                  <RollText>Connect Telegram</RollText>
                </button>
              </div>
            </article>
          </div>
        </section>

        {/* 4. Drop it. Keep it. Share it. */}
        <section className="sl-marquee-section rounded-[28px] sm:rounded-[40px] bg-[#161616] border border-[#2A2A2A] py-14 sm:py-20 overflow-hidden space-y-10">
          <div className="px-6 text-center overflow-hidden">
            <h2 className="sl-section-heading font-display font-semibold text-3xl sm:text-6xl text-[#F2F2F2]">
              Drop it. Keep it. Share it.
            </h2>
          </div>

          <div className="space-y-4">
            {renderBrickRow(BRICK_ROW_1, "sl-marquee-1")}
            {renderBrickRow(BRICK_ROW_2, "sl-marquee-2")}
            {renderBrickRow(BRICK_ROW_3, "sl-marquee-3")}
          </div>
        </section>

        {/* 5. How your files are protected */}
        <section id="security" className="scroll-mt-24 space-y-5">
          <div className="px-2 flex items-center justify-between gap-4">
            <div className="overflow-hidden">
              <h2 className="sl-section-heading font-display font-semibold text-3xl sm:text-5xl text-[#F2F2F2]">
                How your files are protected
              </h2>
            </div>
            {/* Decorative locker dial turning on scroll */}
            <svg
              viewBox="0 0 64 64"
              className="sl-locker-dial hidden sm:block h-14 w-14 shrink-0 text-[#9A9A9A] will-change-transform"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              aria-hidden="true"
            >
              <circle cx="32" cy="32" r="28" strokeOpacity="0.35" />
              <circle cx="32" cy="32" r="18" strokeOpacity="0.55" />
              <circle cx="32" cy="32" r="5" fill="#0A66F5" stroke="none" />
              <line x1="32" y1="6" x2="32" y2="14" stroke="#F2F2F2" strokeWidth="2.5" strokeLinecap="round" />
              <line x1="32" y1="50" x2="32" y2="58" strokeOpacity="0.4" strokeLinecap="round" />
              <line x1="6" y1="32" x2="14" y2="32" strokeOpacity="0.4" strokeLinecap="round" />
              <line x1="50" y1="32" x2="58" y2="32" strokeOpacity="0.4" strokeLinecap="round" />
            </svg>
          </div>
          <div className="grid gap-5 md:grid-cols-2">
            <div className="rounded-[24px] bg-[#161616] border border-[#2A2A2A] p-7 sm:p-9 space-y-3">
              <h3 className="font-display font-semibold text-2xl text-[#CFC6FF]">
                Email
              </h3>
              <p className="text-base text-[#F2F2F2]/90 leading-relaxed">
                Files are encrypted server-side with AES-256-GCM before reaching
                two private Telegram channels (helps against accidental deletion,
                though both share Telegram as the storage backend). Add optional
                browser-side encryption (<code className="font-mono text-sm">SLB2</code>)
                for zero-knowledge privacy.
              </p>
            </div>
            <div className="rounded-[24px] bg-[#161616] border border-[#2A2A2A] p-7 sm:p-9 space-y-3">
              <h3 className="font-display font-semibold text-2xl text-[#FFD59A]">
                Self Host
              </h3>
              <p className="text-base text-[#F2F2F2]/90 leading-relaxed">
                Browser-only mode straight to your private SkyLocker Drive
                channel, with optional Vault &amp; encrypted folders locked by
                your own passphrase.
              </p>
            </div>
          </div>
        </section>

        {/* 6. Status & Support */}
        <section id="support" className="scroll-mt-24 grid gap-5 md:grid-cols-3">
          <div className="rounded-[24px] bg-[#161616] border border-[#2A2A2A] p-7 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-display font-semibold text-xl text-[#F2F2F2]">
                Self Host
              </h2>
              <span className="rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                Live
              </span>
            </div>
            <ul className="space-y-2.5 text-sm text-[#F2F2F2]/85 leading-relaxed">
              <li className="flex items-start gap-2.5">
                <span aria-hidden="true" className="mt-1.5 h-1.5 w-1.5 rounded-full bg-emerald-400 shrink-0" />
                <span>Private SkyLocker Drive channel in your Telegram</span>
              </li>
              <li className="flex items-start gap-2.5">
                <span aria-hidden="true" className="mt-1.5 h-1.5 w-1.5 rounded-full bg-emerald-400 shrink-0" />
                <span>Upload, preview and download straight from browser</span>
              </li>
              <li className="flex items-start gap-2.5">
                <span aria-hidden="true" className="mt-1.5 h-1.5 w-1.5 rounded-full bg-emerald-400 shrink-0" />
                <span>Optional Vault &amp; encrypted folders</span>
              </li>
            </ul>
          </div>

          <div className="rounded-[24px] bg-[#161616] border border-[#2A2A2A] p-7 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-display font-semibold text-xl text-[#F2F2F2]">
                Email mode
              </h2>
              <span className="rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                Live
              </span>
            </div>
            <ul className="space-y-2.5 text-sm text-[#F2F2F2]/85 leading-relaxed">
              <li className="flex items-start gap-2.5">
                <span aria-hidden="true" className="mt-1.5 h-1.5 w-1.5 rounded-full bg-emerald-400 shrink-0" />
                <span>Free verified email sign-up (6-digit OTP), no Telegram needed</span>
              </li>
              <li className="flex items-start gap-2.5">
                <span aria-hidden="true" className="mt-1.5 h-1.5 w-1.5 rounded-full bg-emerald-400 shrink-0" />
                <span>Customizable file &amp; folder share links</span>
              </li>
              <li className="flex items-start gap-2.5">
                <span aria-hidden="true" className="mt-1.5 h-1.5 w-1.5 rounded-full bg-emerald-400 shrink-0" />
                <span>AES-256-GCM encryption + stock WebDAV / rclone support</span>
              </li>
            </ul>
          </div>

          <div className="rounded-[24px] bg-[#161616] border border-[#2A2A2A] p-7 flex flex-col justify-between gap-5">
            <div className="space-y-2">
              <h2 className="font-display font-semibold text-xl text-[#F2F2F2]">
                Support
              </h2>
              <p className="text-sm text-[#9A9A9A] leading-relaxed">
                Solo indie project, built on a small budget.
              </p>
            </div>

            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setShowUpi((v) => !v)}
                  aria-expanded={showUpi}
                  className="rounded-[12px] bg-[#F2F2F2] text-[#0B0B0B] px-4 py-2 text-xs font-semibold hover:bg-[#CFC6FF] transition-colors cursor-pointer"
                >
                  Optional support via UPI
                </button>
                <a
                  href={GITHUB_REPO_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-[12px] border border-[#2A2A2A] bg-[#0B0B0B] text-[#F2F2F2] px-4 py-2 text-xs font-medium hover:bg-[#1F1F1F] transition-colors"
                >
                  <GitHubIcon className="h-3.5 w-3.5" />
                  <span>GitHub</span>
                </a>
              </div>

              {showUpi ? (
                <div className="rounded-[14px] border border-[#2A2A2A] bg-[#0B0B0B] p-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <code className="font-mono text-xs text-[#F2F2F2] select-all truncate">
                      {SUPPORT_UPI_ID}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopyUpi()}
                      className="shrink-0 rounded-[8px] border border-[#2A2A2A] bg-[#161616] px-2.5 py-1 text-[11px] font-medium text-[#F2F2F2] hover:bg-[#242424] transition-colors cursor-pointer"
                    >
                      {upiCopied ? "Copied" : "Copy"}
                    </button>
                  </div>
                  <a
                    href={SUPPORT_UPI_URL}
                    className="inline-flex w-full items-center justify-center rounded-[8px] bg-[#0A66F5] px-3 py-1.5 text-[11px] font-semibold text-[#F2F2F2] hover:bg-[#2577F7] transition-colors"
                  >
                    Open UPI app
                  </a>
                </div>
              ) : null}
            </div>
          </div>
        </section>

        {/* 7. Closing card */}
        <section className="rounded-[24px] bg-[#161616] border border-[#2A2A2A] px-6 sm:px-12 py-14 sm:py-20 text-center space-y-6">
          <div className="overflow-hidden">
            <h2 className="sl-section-heading font-display font-semibold text-4xl sm:text-6xl text-[#F2F2F2]">
              Open your locker
            </h2>
          </div>
          <p className="text-base text-[#9A9A9A] max-w-md mx-auto">
            {CLOUD_ENABLED
              ? "Sign in with your verified email account, or connect your own Telegram right from the browser."
              : "Connect your own Telegram right from the browser. No server required."}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={onOpenLogin}
              className="sl-magnetic rounded-[14px] bg-[#F2F2F2] text-[#0B0B0B] px-7 py-3.5 text-base font-medium hover:bg-[#CFC6FF] transition-colors cursor-pointer"
            >
              <RollText>Open your locker</RollText>
            </button>
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 rounded-[14px] border border-[#2A2A2A] bg-[#0B0B0B] text-[#F2F2F2] px-5 py-3.5 text-sm font-medium hover:bg-[#1F1F1F] transition-colors"
            >
              <GitHubIcon className="h-4 w-4" />
              <span>Star on GitHub</span>
            </a>
          </div>
          <p className="text-xs text-[#9A9A9A]">
            Open source — inspect the code, run it yourself, or star the repo.
          </p>
        </section>
      </main>

      {/* 7. Blue footer */}
      <footer className="sl-footer max-w-[1360px] mx-auto rounded-[28px] sm:rounded-[40px] bg-[#0A66F5] text-[#F2F2F2] px-6 sm:px-12 pt-10 sm:pt-14 pb-6 overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-6 pb-10 sm:pb-16">
          <div className="flex flex-wrap items-center gap-6 text-sm font-medium">
            <a href="#how-it-works" className="hover:underline">
              <RollText>How it works</RollText>
            </a>
            <a href="#security" className="hover:underline">
              <RollText>Security</RollText>
            </a>
            <a
              href="/privacy"
              onClick={(e) => {
                e.preventDefault();
                onOpenLegal("privacy");
              }}
              className="hover:underline"
            >
              <RollText>Privacy</RollText>
            </a>
            <a
              href="/terms"
              onClick={(e) => {
                e.preventDefault();
                onOpenLegal("terms");
              }}
              className="hover:underline"
            >
              <RollText>Terms</RollText>
            </a>
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 hover:underline"
            >
              <GitHubIcon className="h-4 w-4" />
              <RollText>GitHub</RollText>
            </a>
            <button
              type="button"
              onClick={onOpenLogin}
              className="hover:underline cursor-pointer"
            >
              <RollText>Sign in</RollText>
            </button>
          </div>
          <p className="text-sm text-[#F2F2F2]/85">
            Uses the Telegram API. Not affiliated with Telegram.
          </p>
        </div>

        <div
          className="font-display font-semibold text-[#F2F2F2] leading-[0.85] tracking-[-0.05em] select-none text-center overflow-hidden"
          style={{ fontSize: "clamp(54px, 16vw, 220px)" }}
          aria-hidden="true"
        >
          {WORDMARK_LETTERS.map((letter, idx) => (
            <span key={`${letter}-${idx}`} className="sl-wordmark-letter inline-block">
              {letter}
            </span>
          ))}
        </div>
      </footer>
    </div>
  );
}

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { pdfjs } from "react-pdf";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.js?url";
import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
} from "lucide-react";
import { URL_ASSETS_ADICIONALES } from "../config/constants";
import "./Book.css";

const ESTANDARES_PUBLIC_URL = `${URL_ASSETS_ADICIONALES}/ESTANDARES-DE-COMPETENCIA-2026.pdf`;
const estandaresPdf = import.meta.env.DEV
  ? "/r2/adicionales/ESTANDARES-DE-COMPETENCIA-2026.pdf"
  : ESTANDARES_PUBLIC_URL;

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

type PDFDocumentProxy = Awaited<ReturnType<typeof pdfjs.getDocument>["promise"]>;

type FlipDirection = "next" | "prev";

interface FlipState {
  direction: FlipDirection;
  fromSpread: number;
  toSpread: number;
  progress: number;
  isAnimating: boolean;
  durationMs: number;
}

const DEFAULT_PAGE_RATIO = 612 / 792;
const FLIP_DURATION_MS = 560;
const RENDER_SCALE = 1.75;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function getSpreadPages(
  spreadIndex: number,
  numPages: number
): [number | null, number | null] {
  if (numPages <= 0) return [null, null];
  if (spreadIndex <= 0) return [null, 1];
  const left = spreadIndex * 2;
  const right = left + 1;
  return [left <= numPages ? left : null, right <= numPages ? right : null];
}

function pageToSpread(page: number): number {
  if (page <= 1) return 0;
  return Math.floor(page / 2);
}

function Book() {
  const sectionRef = useRef<HTMLElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const [shouldLoad, setShouldLoad] = useState(false);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [pageRatio, setPageRatio] = useState(DEFAULT_PAGE_RATIO);
  const [loadProgress, setLoadProgress] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 768 : false
  );

  // Estado unificado de página actual (1-indexed) y spread actual
  const [currentPage, setCurrentPage] = useState(1);
  const [spreadIndex, setSpreadIndex] = useState(0);
  const [singleFlipAnim, setSingleFlipAnim] = useState<FlipDirection | null>(
    null
  );

  const [flipState, setFlipState] = useState<FlipState | null>(null);
  const flipTimerRef = useRef<number | null>(null);

  const [stageSize, setStageSize] = useState({ width: 960, height: 600 });
  const [pageInput, setPageInput] = useState("1");

  const [pageImages, setPageImages] = useState<Record<number, string>>({});
  const pageUrlsRef = useRef<Map<number, string>>(new Map());
  const renderingPagesRef = useRef<Set<number>>(new Set());

  // Estado para arrastre interactivo con ratón o tacto
  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    startTime: number;
    side: "left" | "right";
    isDragging: boolean;
    lastProgress: number;
    direction: FlipDirection;
  } | null>(null);

  const effectiveMode: "spread" | "single" = isMobile ? "single" : "spread";
  const maxSpread = useMemo(
    () => (numPages > 1 ? Math.ceil((numPages - 1) / 2) : 0),
    [numPages]
  );

  // Detectar móvil
  useEffect(() => {
    const onResize = () => {
      setIsMobile(window.innerWidth < 768);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Medir contenedor del escenario para escalar el libro sin deformarse
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;

    const updateSize = () => {
      const rect = stageEl.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height });
      }
    };

    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(stageEl);
    return () => observer.disconnect();
  }, []);

  // Cargar PDF cuando el componente se acerca al viewport
  useEffect(() => {
    const section = sectionRef.current;
    if (!section || typeof IntersectionObserver === "undefined") {
      setShouldLoad(true);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setShouldLoad(true);
          observer.disconnect();
        }
      },
      { rootMargin: "500px" }
    );

    observer.observe(section);
    return () => observer.disconnect();
  }, []);

  // Limpiar URLs de blobs al desmontar
  useEffect(() => {
    const pageUrls = pageUrlsRef.current;
    return () => {
      if (flipTimerRef.current !== null) {
        window.clearTimeout(flipTimerRef.current);
      }
      pageUrls.forEach((url) => URL.revokeObjectURL(url));
      pageUrls.clear();
    };
  }, []);

  // Cargar documento PDF con PDF.js
  useEffect(() => {
    if (!shouldLoad) return;

    let cancelled = false;
    let activeDoc: PDFDocumentProxy | null = null;

    setLoadError(null);
    setLoadProgress(0);
    setPdfDoc(null);
    setNumPages(0);
    renderingPagesRef.current.clear();

    let activeTask: ReturnType<typeof pdfjs.getDocument> | null = null;
    const fetchController = new AbortController();
    const requestUrl =
      retryToken > 0 ? `${estandaresPdf}?r=${retryToken}` : estandaresPdf;

    const loadViaRange = async () => {
      const loadingTask = pdfjs.getDocument({
        url: requestUrl,
        rangeChunkSize: 131072,
        disableAutoFetch: false,
        disableStream: false,
        withCredentials: false,
      });
      activeTask = loadingTask;

      loadingTask.onProgress = (progress: { loaded: number; total: number }) => {
        if (cancelled) return;
        if (progress.total > 0) {
          const pct = clamp(
            Math.round((progress.loaded / progress.total) * 100),
            0,
            99
          );
          setLoadProgress(pct);
        }
      };

      return loadingTask.promise;
    };

    const loadViaDirectFetch = async () => {
      const sep = estandaresPdf.includes("?") ? "&" : "?";
      const fallbackUrl = `${estandaresPdf}${sep}cb=${Date.now()}`;
      const response = await fetch(fallbackUrl, {
        mode: "cors",
        credentials: "omit",
        signal: fetchController.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} al descargar el catálogo PDF`);
      }

      const contentLength = Number(response.headers.get("content-length") || 0);
      let data: Uint8Array;

      if (response.body && contentLength > 0) {
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let received = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (cancelled) {
            await reader.cancel();
            throw new Error("Carga cancelada");
          }
          if (value) {
            chunks.push(value);
            received += value.byteLength;
            setLoadProgress(
              clamp(Math.round((received / contentLength) * 100), 0, 99)
            );
          }
        }

        data = new Uint8Array(received);
        let offset = 0;
        for (const chunk of chunks) {
          data.set(chunk, offset);
          offset += chunk.byteLength;
        }
      } else {
        data = new Uint8Array(await response.arrayBuffer());
      }

      const loadingTask = pdfjs.getDocument({ data });
      activeTask = loadingTask;
      return loadingTask.promise;
    };

    loadViaRange()
      .catch(async (firstErr: unknown) => {
        if (cancelled) throw firstErr;
        // Reintentar saltando caché previa y sin cabecera Range
        return loadViaDirectFetch();
      })
      .then(async (doc) => {
        if (cancelled) {
          await doc.destroy();
          return;
        }
        activeDoc = doc;
        const firstPage = await doc.getPage(1);
        if (cancelled) return;
        const viewport = firstPage.getViewport({ scale: 1 });
        if (viewport.width > 0 && viewport.height > 0) {
          setPageRatio(viewport.width / viewport.height);
        }
        setNumPages(doc.numPages);
        setPdfDoc(doc);
        setLoadProgress(100);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        console.error("Error al cargar el catálogo PDF desde R2:", err);
        const detail = err instanceof Error ? err.message : String(err);
        setLoadError(
          `No se pudo cargar el catálogo de Estándares de Competencia (${detail}).`
        );
      });

    return () => {
      cancelled = true;
      fetchController.abort();
      activeTask?.destroy();
      if (activeDoc) {
        activeDoc.destroy();
      }
    };
  }, [shouldLoad, retryToken]);

  // Renderizar una página a Blob URL (sin sonido, en memoria)
  const renderPageToUrl = useCallback(
    async (pageNum: number) => {
      if (!pdfDoc || pageNum < 1 || pageNum > numPages) return;

      const urlMap = pageUrlsRef.current;
      const inFlight = renderingPagesRef.current;

      if (urlMap.has(pageNum) || inFlight.has(pageNum)) return;
      inFlight.add(pageNum);

      try {
        const page = await pdfDoc.getPage(pageNum);
        const viewport = page.getViewport({ scale: RENDER_SCALE });

        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);

        const context = canvas.getContext("2d", { alpha: false });
        if (!context) return;

        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, canvas.width, canvas.height);

        await page.render({ canvasContext: context, viewport }).promise;

        const blob = await new Promise<Blob | null>((resolve) => {
          canvas.toBlob(
            (result) => {
              if (result) {
                resolve(result);
              } else {
                canvas.toBlob(resolve, "image/jpeg", 0.9);
              }
            },
            "image/webp",
            0.9
          );
        });

        if (!blob) return;
        const objectUrl = URL.createObjectURL(blob);
        urlMap.set(pageNum, objectUrl);

        setPageImages((prev) =>
          prev[pageNum] ? prev : { ...prev, [pageNum]: objectUrl }
        );
      } catch (err) {
        console.error(`Error renderizando página ${pageNum}:`, err);
      } finally {
        inFlight.delete(pageNum);
      }
    },
    [pdfDoc, numPages]
  );

  // Pre-renderizar páginas visibles y adyacentes para giros fluidos
  useEffect(() => {
    if (!pdfDoc || numPages === 0) return;

    const priorityPages: number[] = [];

    if (effectiveMode === "spread") {
      const [l, r] = getSpreadPages(spreadIndex, numPages);
      if (l) priorityPages.push(l);
      if (r) priorityPages.push(r);

      const [nl, nr] = getSpreadPages(spreadIndex + 1, numPages);
      if (nl) priorityPages.push(nl);
      if (nr) priorityPages.push(nr);

      const [pl, pr] = getSpreadPages(spreadIndex - 1, numPages);
      if (pl) priorityPages.push(pl);
      if (pr) priorityPages.push(pr);

      const [n2l, n2r] = getSpreadPages(spreadIndex + 2, numPages);
      if (n2l) priorityPages.push(n2l);
      if (n2r) priorityPages.push(n2r);
    } else {
      priorityPages.push(
        currentPage,
        currentPage + 1,
        currentPage - 1,
        currentPage + 2,
        currentPage - 2
      );
    }

    const unique = Array.from(
      new Set(priorityPages.filter((p) => p >= 1 && p <= numPages))
    );

    let cancelled = false;
    (async () => {
      for (const pageNum of unique) {
        if (cancelled) break;
        await renderPageToUrl(pageNum);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [pdfDoc, numPages, effectiveMode, spreadIndex, currentPage, renderPageToUrl]);

  // Sincronizar input del número de página
  useEffect(() => {
    const activePage =
      effectiveMode === "spread"
        ? spreadIndex === 0
          ? 1
          : spreadIndex * 2
        : currentPage;
    setPageInput(String(activePage));
  }, [effectiveMode, spreadIndex, currentPage]);

  const commitSpread = useCallback(
    (nextSpread: number) => {
      const clamped = clamp(nextSpread, 0, maxSpread);
      setSpreadIndex(clamped);
      setCurrentPage(clamped === 0 ? 1 : clamped * 2);
      setFlipState(null);
    },
    [maxSpread]
  );

  // Ejecutar giro 3D animado en modo doble página
  const animateSpreadFlip = useCallback(
    (direction: FlipDirection, startProgress = 0) => {
      if (numPages === 0 || flipState?.isAnimating) return;

      const targetSpread =
        direction === "next" ? spreadIndex + 1 : spreadIndex - 1;
      if (targetSpread < 0 || targetSpread > maxSpread) return;

      if (flipTimerRef.current !== null) {
        window.clearTimeout(flipTimerRef.current);
      }

      const prefersReducedMotion =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

      if (prefersReducedMotion) {
        commitSpread(targetSpread);
        return;
      }

      const remainingMs = Math.max(
        180,
        Math.round(FLIP_DURATION_MS * (1 - startProgress))
      );

      setFlipState({
        direction,
        fromSpread: spreadIndex,
        toSpread: targetSpread,
        progress: startProgress,
        isAnimating: true,
        durationMs: remainingMs,
      });

      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setFlipState((prev) =>
            prev ? { ...prev, progress: 1, isAnimating: true } : null
          );
        });
      });

      flipTimerRef.current = window.setTimeout(() => {
        commitSpread(targetSpread);
      }, remainingMs);
    },
    [numPages, flipState?.isAnimating, spreadIndex, maxSpread, commitSpread]
  );

  const cancelDragFlip = useCallback(
    (
      fromSpread: number,
      toSpread: number,
      direction: FlipDirection,
      startProgress: number
    ) => {
      if (flipTimerRef.current !== null) {
        window.clearTimeout(flipTimerRef.current);
      }
      const durationMs = 260;
      setFlipState({
        direction,
        fromSpread,
        toSpread,
        progress: startProgress,
        isAnimating: true,
        durationMs,
      });
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setFlipState((prev) => (prev ? { ...prev, progress: 0 } : null));
        });
      });
      flipTimerRef.current = window.setTimeout(() => {
        setFlipState(null);
      }, durationMs);
    },
    []
  );

  const goNext = useCallback(() => {
    if (numPages === 0) return;
    if (effectiveMode === "spread") {
      animateSpreadFlip("next");
    } else if (currentPage < numPages) {
      setSingleFlipAnim("next");
      setCurrentPage((p) => clamp(p + 1, 1, numPages));
    }
  }, [numPages, effectiveMode, animateSpreadFlip, currentPage]);

  const goPrev = useCallback(() => {
    if (numPages === 0) return;
    if (effectiveMode === "spread") {
      animateSpreadFlip("prev");
    } else if (currentPage > 1) {
      setSingleFlipAnim("prev");
      setCurrentPage((p) => clamp(p - 1, 1, numPages));
    }
  }, [numPages, effectiveMode, animateSpreadFlip, currentPage]);

  const jumpToPage = useCallback(
    (targetPage: number) => {
      if (numPages === 0) return;
      const clamped = clamp(targetPage, 1, numPages);
      if (flipTimerRef.current !== null) {
        window.clearTimeout(flipTimerRef.current);
      }
      setFlipState(null);
      setCurrentPage(clamped);
      setSpreadIndex(pageToSpread(clamped));
    },
    [numPages]
  );

  // Navegación con teclado dentro del visor
  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement)?.tagName === "INPUT") return;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      goNext();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      goPrev();
    } else if (e.key === "Home") {
      e.preventDefault();
      jumpToPage(1);
    } else if (e.key === "End" && numPages > 0) {
      e.preventDefault();
      jumpToPage(numPages);
    }
  };

  // Calcular dimensiones exactas del libro dentro del escenario disponible
  const bookDimensions = useMemo(() => {
    const horizontalPad = isMobile ? 28 : 132;
    const verticalPad = isMobile ? 32 : 52;
    const availW = Math.max(240, stageSize.width - horizontalPad);
    const availH = Math.max(300, stageSize.height - verticalPad);

    if (effectiveMode === "spread") {
      const spreadAspect = pageRatio * 2;
      let width = availW;
      let height = width / spreadAspect;
      if (height > availH) {
        height = availH;
        width = height * spreadAspect;
      }
      return {
        width: Math.round(width),
        height: Math.round(height),
      };
    }

    let width = availW;
    let height = width / pageRatio;
    if (height > availH) {
      height = availH;
      width = height * pageRatio;
    }
    return {
      width: Math.round(width),
      height: Math.round(height),
    };
  }, [stageSize, effectiveMode, pageRatio, isMobile]);

  // Manejo de clic y arrastre sobre las páginas
  const handleBookPointerDown = (
    e: ReactPointerEvent<HTMLDivElement>,
    side: "left" | "right"
  ) => {
    if (numPages === 0 || flipState?.isAnimating) return;

    if (effectiveMode === "spread") {
      const canFlip =
        (side === "right" && spreadIndex < maxSpread) ||
        (side === "left" && spreadIndex > 0);
      if (!canFlip) return;
    } else {
      const canFlip =
        (side === "right" && currentPage < numPages) ||
        (side === "left" && currentPage > 1);
      if (!canFlip) return;
    }

    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startTime: performance.now(),
      side,
      isDragging: false,
      lastProgress: 0,
      direction: side === "right" ? "next" : "prev",
    };
  };

  const handleBookPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || !drag.active || drag.pointerId !== e.pointerId) return;

    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;

    if (!drag.isDragging) {
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy)) return;
      drag.isDragging = true;
    }

    if (effectiveMode === "spread") {
      const pageWidth = Math.max(160, bookDimensions.width / 2);
      const rawProgress =
        drag.direction === "next" ? -dx / pageWidth : dx / pageWidth;
      const progress = clamp(rawProgress, 0, 0.98);
      drag.lastProgress = progress;

      const targetSpread =
        drag.direction === "next" ? spreadIndex + 1 : spreadIndex - 1;
      if (targetSpread < 0 || targetSpread > maxSpread) return;

      setFlipState({
        direction: drag.direction,
        fromSpread: spreadIndex,
        toSpread: targetSpread,
        progress,
        isAnimating: false,
        durationMs: FLIP_DURATION_MS,
      });
    } else {
      const pageWidth = Math.max(180, bookDimensions.width);
      const rawProgress =
        drag.direction === "next" ? -dx / pageWidth : dx / pageWidth;
      drag.lastProgress = clamp(rawProgress, 0, 1);
    }
  };

  const handleBookPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || !drag.active || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;

    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    const dx = e.clientX - drag.startX;
    const elapsed = Math.max(1, performance.now() - drag.startTime);
    const velocity = Math.abs(dx) / elapsed;

    if (!drag.isDragging) {
      // Clic / toque limpio: girar página
      if (drag.side === "right") {
        goNext();
      } else {
        goPrev();
      }
      return;
    }

    if (effectiveMode === "spread") {
      const targetSpread =
        drag.direction === "next" ? spreadIndex + 1 : spreadIndex - 1;
      if (targetSpread < 0 || targetSpread > maxSpread) {
        setFlipState(null);
        return;
      }

      if (drag.lastProgress > 0.24 || velocity > 0.35) {
        animateSpreadFlip(drag.direction, drag.lastProgress);
      } else {
        cancelDragFlip(
          spreadIndex,
          targetSpread,
          drag.direction,
          drag.lastProgress
        );
      }
    } else if (drag.lastProgress > 0.18 || velocity > 0.3) {
      if (drag.direction === "next") {
        goNext();
      } else {
        goPrev();
      }
    }
  };

  const handlePageJumpSubmit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = Number.parseInt(pageInput, 10);
    if (!Number.isNaN(parsed)) {
      jumpToPage(parsed);
    }
  };

  // Determinar páginas visibles en modo doble página considerando animación activa
  const [baseLeft, baseRight] = getSpreadPages(spreadIndex, numPages);
  let visibleLeft = baseLeft;
  let visibleRight = baseRight;
  let leafFrontPage: number | null = null;
  let leafBackPage: number | null = null;
  let bookShiftPercent = spreadIndex === 0 ? -25 : 0;

  if (flipState) {
    const [fromL, fromR] = getSpreadPages(flipState.fromSpread, numPages);
    const [toL, toR] = getSpreadPages(flipState.toSpread, numPages);

    if (flipState.direction === "next") {
      visibleLeft = fromL;
      visibleRight = toR;
      leafFrontPage = fromR;
      leafBackPage = toL;
      if (flipState.fromSpread === 0) {
        bookShiftPercent = -25 * (1 - flipState.progress);
      }
    } else {
      visibleLeft = toL;
      visibleRight = fromR;
      leafFrontPage = fromL;
      leafBackPage = toR;
      if (flipState.toSpread === 0) {
        bookShiftPercent = -25 * flipState.progress;
      }
    }
  }

  const canGoPrev =
    effectiveMode === "spread" ? spreadIndex > 0 : currentPage > 1;
  const canGoNext =
    effectiveMode === "spread"
      ? spreadIndex < maxSpread
      : currentPage < numPages;

  const activeRangeText =
    numPages === 0
      ? "Cargando..."
      : effectiveMode === "single"
        ? `Página ${currentPage} de ${numPages}`
        : spreadIndex === 0
          ? `Portada · 1 de ${numPages}`
          : baseRight
            ? `Páginas ${baseLeft}–${baseRight} de ${numPages}`
            : `Página ${baseLeft} de ${numPages}`;

  const renderPageSlot = (pageNum: number | null) => {
    if (!pageNum) return null;
    const src = pageImages[pageNum];

    return (
      <div className="book-page-inner">
        {src ? (
          <img
            src={src}
            alt={`Estándares de Competencia 2026 - Página ${pageNum}`}
            className="book-page-img"
            draggable={false}
          />
        ) : (
          <div className="book-page-loading">
            <span className="book-spinner" aria-hidden="true" />
            <span>Cargando página {pageNum}...</span>
          </div>
        )}
        <span className="book-page-number-tag">{pageNum}</span>
      </div>
    );
  };

  return (
    <section
      ref={sectionRef}
      className="book-section"
      aria-label="Catálogo de Estándares de Competencia 2026"
    >
      <div className="book-wrapper">
        <div className="book-shell" tabIndex={0} onKeyDown={handleKeyDown}>
          {/* Barra superior */}
          <div className="book-topbar">
            <div className="book-topbar-left">
              <span className="book-topbar-doc">
                Catálogo de Estándares de Competencia
              </span>
            </div>
          </div>

          {/* Escenario 3D del libro */}
          <div ref={stageRef} className="book-stage-wrap">
            <button
              type="button"
              className="book-side-arrow prev"
              onClick={goPrev}
              disabled={!canGoPrev}
              aria-label="Página anterior"
            >
              <ChevronLeft size={22} aria-hidden="true" />
            </button>

            <div
              className="book-perspective"
              style={{
                width: `${bookDimensions.width}px`,
                height: `${bookDimensions.height}px`,
              }}
            >
              {effectiveMode === "spread" ? (
                <div
                  className={`book-spread ${
                    flipState && !flipState.isAnimating ? "no-transition" : ""
                  }`}
                  style={{
                    transform: `translateX(${bookShiftPercent}%)`,
                    transitionDuration: flipState?.isAnimating
                      ? `${flipState.durationMs}ms`
                      : undefined,
                  }}
                >
                  {/* Grosor de hojas apiladas */}
                  {spreadIndex > 0 && <div className="book-stack-edge left" />}
                  {spreadIndex < maxSpread && (
                    <div className="book-stack-edge right" />
                  )}

                  {/* Mitad izquierda */}
                  <div
                    className={`book-half left ${
                      !visibleLeft ? "is-empty" : ""
                    } ${canGoPrev ? "is-interactive" : ""}`}
                    onPointerDown={(e) => handleBookPointerDown(e, "left")}
                    onPointerMove={handleBookPointerMove}
                    onPointerUp={handleBookPointerUp}
                    onPointerCancel={handleBookPointerUp}
                  >
                    {renderPageSlot(visibleLeft)}
                    {canGoPrev && <div className="book-corner-curl left" />}
                  </div>

                  {/* Mitad derecha */}
                  <div
                    className={`book-half right ${
                      !visibleRight ? "is-empty" : ""
                    } ${spreadIndex === 0 && !flipState ? "is-cover-right" : ""} ${
                      canGoNext ? "is-interactive" : ""
                    }`}
                    onPointerDown={(e) => handleBookPointerDown(e, "right")}
                    onPointerMove={handleBookPointerMove}
                    onPointerUp={handleBookPointerUp}
                    onPointerCancel={handleBookPointerUp}
                  >
                    {renderPageSlot(visibleRight)}
                    {canGoNext && <div className="book-corner-curl right" />}
                  </div>

                  {/* Sombra del lomo central cuando está abierto */}
                  {(spreadIndex > 0 || flipState) && (
                    <div className="book-spine-shadow" />
                  )}

                  {/* Hoja 3D en movimiento */}
                  {flipState && (
                    <div
                      className={`book-turning-leaf ${
                        flipState.direction === "next"
                          ? "from-right"
                          : "from-left"
                      } ${flipState.isAnimating ? "is-animating" : ""}`}
                      style={{
                        transform:
                          flipState.direction === "next"
                            ? `rotateY(${-flipState.progress * 180}deg)`
                            : `rotateY(${flipState.progress * 180}deg)`,
                        transitionDuration: flipState.isAnimating
                          ? `${flipState.durationMs}ms`
                          : undefined,
                      }}
                    >
                      <div className="book-leaf-face front">
                        {renderPageSlot(leafFrontPage)}
                        <div
                          className="book-leaf-shade"
                          style={{
                            background:
                              "linear-gradient(to left, rgba(0,0,0,0.18), transparent 45%)",
                            opacity:
                              Math.sin(flipState.progress * Math.PI) * 0.85,
                          }}
                        />
                      </div>

                      <div className="book-leaf-face back">
                        {renderPageSlot(leafBackPage)}
                        <div
                          className="book-leaf-shade"
                          style={{
                            background:
                              "linear-gradient(to right, rgba(0,0,0,0.18), transparent 45%)",
                            opacity:
                              Math.sin(flipState.progress * Math.PI) * 0.85,
                          }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="book-single">
                  <div
                    key={currentPage}
                    className={`book-single-card is-interactive ${
                      singleFlipAnim === "next"
                        ? "flip-next"
                        : singleFlipAnim === "prev"
                          ? "flip-prev"
                          : ""
                    }`}
                    onAnimationEnd={() => setSingleFlipAnim(null)}
                    onPointerDown={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      const clickX = e.clientX - rect.left;
                      handleBookPointerDown(
                        e,
                        clickX >= rect.width * 0.4 ? "right" : "left"
                      );
                    }}
                    onPointerMove={handleBookPointerMove}
                    onPointerUp={handleBookPointerUp}
                    onPointerCancel={handleBookPointerUp}
                  >
                    {renderPageSlot(currentPage)}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              className="book-side-arrow next"
              onClick={goNext}
              disabled={!canGoNext}
              aria-label="Página siguiente"
            >
              <ChevronRight size={22} aria-hidden="true" />
            </button>

            {/* Estado inicial de carga o error */}
            {(numPages === 0 || loadError) && (
              <div className="book-init-overlay" role="status">
                {loadError ? (
                  <>
                    <p>{loadError}</p>
                    <div className="book-error-actions">
                      <button
                        type="button"
                        className="book-retry-btn"
                        onClick={() => setRetryToken((t) => t + 1)}
                      >
                        Reintentar
                      </button>
                      <a
                        href={ESTANDARES_PUBLIC_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="book-fallback-link"
                      >
                        Abrir PDF
                      </a>
                    </div>
                  </>
                ) : (
                  <>
                    <span className="book-spinner" aria-hidden="true" />
                    <span>
                      Preparando libro interactivo{" "}
                      {loadProgress > 0 ? `(${loadProgress}%)` : "..."}
                    </span>
                    <div className="book-progress-track">
                      <div
                        className="book-progress-fill"
                        style={{ width: `${Math.max(12, loadProgress)}%` }}
                      />
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          {/* Barra inferior con controles y deslizador */}
          <div className="book-bottombar">
            <div className="book-nav-group">
              <button
                type="button"
                className="book-icon-btn"
                onClick={() => jumpToPage(1)}
                disabled={!canGoPrev}
                aria-label="Ir al inicio"
                title="Primera página"
              >
                <ChevronsLeft size={16} aria-hidden="true" />
              </button>

              <button
                type="button"
                className="book-icon-btn"
                onClick={goPrev}
                disabled={!canGoPrev}
                aria-label="Página anterior"
                title="Anterior"
              >
                <ChevronLeft size={16} aria-hidden="true" />
              </button>

              <form onSubmit={handlePageJumpSubmit} className="book-page-jump">
                <span>Pág.</span>
                <input
                  type="number"
                  min={1}
                  max={numPages || 1}
                  value={pageInput}
                  onChange={(e) => setPageInput(e.target.value)}
                  onBlur={() => {
                    const parsed = Number.parseInt(pageInput, 10);
                    if (!Number.isNaN(parsed)) {
                      jumpToPage(parsed);
                    }
                  }}
                  className="book-page-input"
                  aria-label="Número de página"
                />
                <span>/ {numPages || "—"}</span>
              </form>

              <button
                type="button"
                className="book-icon-btn"
                onClick={goNext}
                disabled={!canGoNext}
                aria-label="Página siguiente"
                title="Siguiente"
              >
                <ChevronRight size={16} aria-hidden="true" />
              </button>

              <button
                type="button"
                className="book-icon-btn"
                onClick={() => jumpToPage(numPages)}
                disabled={!canGoNext}
                aria-label="Ir al final"
                title="Última página"
              >
                <ChevronsRight size={16} aria-hidden="true" />
              </button>
            </div>

            <div className="book-scrubber-wrap">
              <input
                type="range"
                min={1}
                max={Math.max(1, numPages)}
                value={
                  effectiveMode === "spread"
                    ? spreadIndex === 0
                      ? 1
                      : spreadIndex * 2
                    : currentPage
                }
                onChange={(e) => jumpToPage(Number(e.target.value))}
                disabled={numPages === 0}
                className="book-scrubber"
                aria-label="Deslizador de páginas"
              />
            </div>

            <span className="book-spread-label" aria-live="polite">
              {activeRangeText}
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}

export default Book;

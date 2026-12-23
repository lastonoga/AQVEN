import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { PatternConfigError } from "./errors";

export type ImageOrientation = "landscape" | "square" | "portrait";

/**
 * Domain-agnostic pixel-level No-Reference Image Quality Assessment (NR-IQA) tier:
 * - `full_bleed`: passes primary full-width / hero resolution, active-edge acutance,
 *   95th-percentile local patch sharpness, and 8x8 DCT blockiness gates.
 * - `grid_tile`: passes medium grid-card resolution and minimum sharpness gates,
 *   suitable for secondary tiles and thumbnails but below primary full-bleed bar.
 * - `thumb_only`: small visible resolution or upscaled soft interpolation blur;
 *   suitable only for compact native-size strips or detail grids.
 * - `degraded`: micro-icon resolution, severe motion/defocus blur, or extreme
 *   8x8 block compression artifacts.
 */
export type ImageTechnicalGrade =
	| "full_bleed"
	| "grid_tile"
	| "thumb_only"
	| "degraded";

export interface ImageDimensions {
	readonly width: number;
	readonly height: number;
}

export interface ImageQualityThresholds {
	readonly targetAspectRatio?: number;
	readonly maxAnalysisEdge?: number;
	readonly minDegradedWidth?: number;
	readonly minDegradedHeight?: number;
	readonly minFullBleedVisibleWidth?: number;
	readonly minFullBleedVisibleHeight?: number;
	readonly minFullBleedAcutance?: number;
	readonly minFullBleedPatchSharpnessP95?: number;
	readonly maxFullBleedBlockiness?: number;
	readonly minGridTileVisibleWidth?: number;
	readonly minGridTileVisibleHeight?: number;
	readonly minGridTileAcutance?: number;
	readonly minGridTilePatchSharpnessP95?: number;
	readonly maxGridTileBlockiness?: number;
	readonly maxDegradedBlockiness?: number;
}

export interface AssessImageQualityOptions extends ImageQualityThresholds {
	/**
	 * Optional search roots for resolving an installed `sharp` package dynamically
	 * when `@aqven/patterns` is linked from a monorepo or workspace root.
	 */
	readonly sharpSearchRoots?: readonly string[];
}

export interface ImageQualityAssessment {
	readonly width: number;
	readonly height: number;
	readonly visibleWidth: number;
	readonly visibleHeight: number;
	readonly orientation: ImageOrientation;
	readonly acutance: number;
	readonly patchSharpnessP95: number;
	readonly blockiness: number;
	readonly technicalScore: number;
	readonly technicalGrade: ImageTechnicalGrade;
}

interface ResolvedThresholds {
	readonly targetAspectRatio: number;
	readonly maxAnalysisEdge: number;
	readonly minDegradedWidth: number;
	readonly minDegradedHeight: number;
	readonly minFullBleedVisibleWidth: number;
	readonly minFullBleedVisibleHeight: number;
	readonly minFullBleedAcutance: number;
	readonly minFullBleedPatchSharpnessP95: number;
	readonly maxFullBleedBlockiness: number;
	readonly minGridTileVisibleWidth: number;
	readonly minGridTileVisibleHeight: number;
	readonly minGridTileAcutance: number;
	readonly minGridTilePatchSharpnessP95: number;
	readonly maxGridTileBlockiness: number;
	readonly maxDegradedBlockiness: number;
}

function resolveThresholds(
	options?: ImageQualityThresholds,
): ResolvedThresholds {
	const targetAspectRatio = options?.targetAspectRatio ?? 1.6;
	if (!Number.isFinite(targetAspectRatio) || targetAspectRatio <= 0) {
		throw new PatternConfigError(
			`targetAspectRatio must be a positive finite number (got ${String(targetAspectRatio)})`,
		);
	}
	const maxAnalysisEdge = Math.floor(options?.maxAnalysisEdge ?? 1600);
	if (!Number.isFinite(maxAnalysisEdge) || maxAnalysisEdge < 32) {
		throw new PatternConfigError(
			`maxAnalysisEdge must be an integer >= 32 (got ${String(options?.maxAnalysisEdge)})`,
		);
	}
	return {
		targetAspectRatio,
		maxAnalysisEdge,
		minDegradedWidth: options?.minDegradedWidth ?? 120,
		minDegradedHeight: options?.minDegradedHeight ?? 90,
		minFullBleedVisibleWidth: options?.minFullBleedVisibleWidth ?? 800,
		minFullBleedVisibleHeight: options?.minFullBleedVisibleHeight ?? 500,
		minFullBleedAcutance: options?.minFullBleedAcutance ?? 0.72,
		minFullBleedPatchSharpnessP95:
			options?.minFullBleedPatchSharpnessP95 ?? 160,
		maxFullBleedBlockiness: options?.maxFullBleedBlockiness ?? 1.42,
		minGridTileVisibleWidth: options?.minGridTileVisibleWidth ?? 520,
		minGridTileVisibleHeight: options?.minGridTileVisibleHeight ?? 325,
		minGridTileAcutance: options?.minGridTileAcutance ?? 0.48,
		minGridTilePatchSharpnessP95: options?.minGridTilePatchSharpnessP95 ?? 50,
		maxGridTileBlockiness: options?.maxGridTileBlockiness ?? 1.65,
		maxDegradedBlockiness: options?.maxDegradedBlockiness ?? 1.95,
	};
}

export function classifyImageOrientation(
	width: number,
	height: number,
): ImageOrientation {
	const ratio = width / Math.max(1, height);
	if (ratio >= 1.15) return "landscape";
	if (ratio <= 0.88) return "portrait";
	return "square";
}

/**
 * Compute effective visible pixel dimensions surviving an `object-cover` crop
 * into `targetAspectRatio` (`width / height`, default `16 / 10 = 1.6`).
 */
export function computeVisibleAspectDimensions(
	width: number,
	height: number,
	targetAspectRatio = 1.6,
): ImageDimensions {
	if (!Number.isFinite(targetAspectRatio) || targetAspectRatio <= 0) {
		throw new PatternConfigError(
			`targetAspectRatio must be > 0 (got ${String(targetAspectRatio)})`,
		);
	}
	const safeW = Math.max(1, Math.round(width));
	const safeH = Math.max(1, Math.round(height));
	return {
		width: Math.max(1, Math.round(Math.min(safeW, safeH * targetAspectRatio))),
		height: Math.max(1, Math.round(Math.min(safeH, safeW / targetAspectRatio))),
	};
}

/**
 * Zero-dependency binary header parser for PNG, GIF, WebP (VP8 / VP8L / VP8X),
 * and JPEG (SOF0..SOF15) image dimensions.
 */
export function readImageHeaderDimensions(
	bytes: Uint8Array,
): ImageDimensions | null {
	const buf = Buffer.isBuffer(bytes)
		? bytes
		: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

	// PNG
	if (
		buf.length >= 24 &&
		buf[0] === 0x89 &&
		buf[1] === 0x50 &&
		buf[2] === 0x4e &&
		buf[3] === 0x47
	) {
		const width = buf.readUInt32BE(16);
		const height = buf.readUInt32BE(20);
		return width > 0 && height > 0 ? { width, height } : null;
	}

	// GIF
	if (
		buf.length >= 10 &&
		buf[0] === 0x47 &&
		buf[1] === 0x49 &&
		buf[2] === 0x46
	) {
		const width = buf.readUInt16LE(6);
		const height = buf.readUInt16LE(8);
		return width > 0 && height > 0 ? { width, height } : null;
	}

	// RIFF WebP
	if (
		buf.length >= 30 &&
		buf.toString("ascii", 0, 4) === "RIFF" &&
		buf.toString("ascii", 8, 12) === "WEBP"
	) {
		const chunk = buf.toString("ascii", 12, 16);
		if (chunk === "VP8 " && buf.length >= 30) {
			return {
				width: buf.readUInt16LE(26) & 0x3fff,
				height: buf.readUInt16LE(28) & 0x3fff,
			};
		}
		if (chunk === "VP8L" && buf.length >= 25) {
			const b0 = buf[21] ?? 0;
			const b1 = buf[22] ?? 0;
			const b2 = buf[23] ?? 0;
			const b3 = buf[24] ?? 0;
			return {
				width: 1 + (((b1 & 0x3f) << 8) | b0),
				height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
			};
		}
		if (chunk === "VP8X" && buf.length >= 30) {
			return {
				width: 1 + buf.readUIntLE(24, 3),
				height: 1 + buf.readUIntLE(27, 3),
			};
		}
	}

	// JPEG SOF markers
	if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
		let offset = 2;
		while (offset + 8 < buf.length) {
			if (buf[offset] !== 0xff) {
				offset += 1;
				continue;
			}
			const marker = buf[offset + 1] ?? 0;
			if (marker === 0xff) {
				offset += 1;
				continue;
			}
			if (marker === 0xd8 || marker === 0xd9) {
				offset += 2;
				continue;
			}
			const segLen = buf.readUInt16BE(offset + 2);
			if (segLen < 2) break;
			if (
				marker >= 0xc0 &&
				marker <= 0xcf &&
				marker !== 0xc4 &&
				marker !== 0xc8 &&
				marker !== 0xcc &&
				offset + 9 <= buf.length
			) {
				const height = buf.readUInt16BE(offset + 5);
				const width = buf.readUInt16BE(offset + 7);
				if (width > 0 && height > 0) return { width, height };
			}
			offset += 2 + segLen;
		}
	}

	return null;
}

function clamp01(value: number): number {
	if (value <= 0) return 0;
	if (value >= 1) return 1;
	return value;
}

/**
 * Compute pixel-level NR-IQA metrics directly on an 8-bit single-channel
 * luminance buffer (`gray.length === analysisWidth * analysisHeight`):
 * - `acutance`: active-edge `mean(|Laplacian|) / mean(|Sobel|)` on `|Sobel| >= 12`
 *   (detects upscaled blurry images without penalizing smooth walls/skies).
 * - `patchSharpnessP95`: 95th-percentile 16x16 block mean squared Laplacian energy.
 * - `blockiness`: 8x8 DCT block-boundary to interior pixel-gradient ratio.
 */
export function assessImageQualityFromGrayscale(
	gray: Uint8Array,
	analysisWidth: number,
	analysisHeight: number,
	nativeDimensions: ImageDimensions,
	options?: ImageQualityThresholds & { readonly isNativeScale?: boolean },
): ImageQualityAssessment {
	const cfg = resolveThresholds(options);
	const nativeW = Math.max(1, Math.round(nativeDimensions.width));
	const nativeH = Math.max(1, Math.round(nativeDimensions.height));
	const visible = computeVisibleAspectDimensions(
		nativeW,
		nativeH,
		cfg.targetAspectRatio,
	);
	const orientation = classifyImageOrientation(nativeW, nativeH);

	const w = Math.max(1, Math.floor(analysisWidth));
	const h = Math.max(1, Math.floor(analysisHeight));
	if (gray.length < w * h || w < 16 || h < 16) {
		const isTiny =
			nativeW < cfg.minDegradedWidth || nativeH < cfg.minDegradedHeight;
		const grade: ImageTechnicalGrade = isTiny
			? "degraded"
			: visible.width >= cfg.minFullBleedVisibleWidth &&
					visible.height >= cfg.minFullBleedVisibleHeight
				? "full_bleed"
				: visible.width >= cfg.minGridTileVisibleWidth &&
						visible.height >= cfg.minGridTileVisibleHeight
					? "grid_tile"
					: "thumb_only";
		return {
			width: nativeW,
			height: nativeH,
			visibleWidth: visible.width,
			visibleHeight: visible.height,
			orientation,
			acutance: 1,
			patchSharpnessP95: 250,
			blockiness: 1,
			technicalScore: isTiny ? 10 : 55,
			technicalGrade: grade,
		};
	}

	let edgeLapSum = 0;
	let edgeGradSum = 0;
	let activeEdges = 0;

	const patchesX = Math.max(1, Math.floor((w - 2) / 16));
	const patchesY = Math.max(1, Math.floor((h - 2) / 16));
	const patchSums = new Float64Array(patchesX * patchesY);
	const patchCounts = new Uint32Array(patchesX * patchesY);

	for (let y = 1; y < h - 1; y += 1) {
		const py = Math.min(patchesY - 1, Math.floor((y - 1) / 16));
		const rowOffset = y * w;
		for (let x = 1; x < w - 1; x += 1) {
			const idx = rowOffset + x;
			const center = gray[idx] ?? 0;
			const top = gray[idx - w] ?? 0;
			const bottom = gray[idx + w] ?? 0;
			const left = gray[idx - 1] ?? 0;
			const right = gray[idx + 1] ?? 0;

			const lap = Math.abs(4 * center - top - bottom - left - right);
			const gx = Math.abs(right - left) * 0.5;
			const gy = Math.abs(bottom - top) * 0.5;
			const grad = gx + gy;

			if (grad >= 12) {
				edgeLapSum += lap;
				edgeGradSum += grad;
				activeEdges += 1;
			}

			const px = Math.min(patchesX - 1, Math.floor((x - 1) / 16));
			const pIdx = py * patchesX + px;
			patchSums[pIdx] = (patchSums[pIdx] ?? 0) + lap * lap;
			patchCounts[pIdx] = (patchCounts[pIdx] ?? 0) + 1;
		}
	}

	const acutanceRaw =
		activeEdges >= 24 && edgeGradSum > 0 ? edgeLapSum / edgeGradSum : 0.35;

	const patchEnergies: number[] = [];
	for (let i = 0; i < patchSums.length; i += 1) {
		const cnt = patchCounts[i] ?? 0;
		if (cnt > 0) {
			patchEnergies.push((patchSums[i] ?? 0) / cnt);
		}
	}
	patchEnergies.sort((a, b) => a - b);
	const p95Index =
		patchEnergies.length > 0
			? Math.min(
					patchEnergies.length - 1,
					Math.floor(patchEnergies.length * 0.95),
				)
			: 0;
	const patchSharpnessP95Raw = patchEnergies[p95Index] ?? 0;

	const measureBlockiness =
		options?.isNativeScale ?? (w === nativeW && h === nativeH);
	let blockinessRaw = 1.0;
	if (measureBlockiness) {
		let boundaryDiffSum = 0;
		let boundaryCount = 0;
		let interiorDiffSum = 0;
		let interiorCount = 0;

		for (let y = 0; y < h; y += 1) {
			const rowOffset = y * w;
			for (let x = 1; x < w; x += 1) {
				const diff = Math.abs(
					(gray[rowOffset + x] ?? 0) - (gray[rowOffset + x - 1] ?? 0),
				);
				if (x % 8 === 0) {
					boundaryDiffSum += diff;
					boundaryCount += 1;
				} else {
					interiorDiffSum += diff;
					interiorCount += 1;
				}
			}
		}
		for (let y = 1; y < h; y += 1) {
			const rowOffset = y * w;
			const prevOffset = (y - 1) * w;
			const isBoundary = y % 8 === 0;
			for (let x = 0; x < w; x += 1) {
				const diff = Math.abs(
					(gray[rowOffset + x] ?? 0) - (gray[prevOffset + x] ?? 0),
				);
				if (isBoundary) {
					boundaryDiffSum += diff;
					boundaryCount += 1;
				} else {
					interiorDiffSum += diff;
					interiorCount += 1;
				}
			}
		}

		const meanBoundary =
			boundaryCount > 0 ? boundaryDiffSum / boundaryCount : 0;
		const meanInterior =
			interiorCount > 0 ? interiorDiffSum / interiorCount : 0;
		blockinessRaw =
			meanInterior > 0.25 ? meanBoundary / (meanInterior + 0.5) : 1.0;
	}

	const acutance = Math.round(acutanceRaw * 100) / 100;
	const patchSharpnessP95 = Math.round(patchSharpnessP95Raw * 10) / 10;
	const blockiness = Math.round(blockinessRaw * 100) / 100;

	const resNorm = clamp01(
		Math.min(visible.width / 1280, 1) * 0.55 +
			Math.min(visible.height / 800, 1) * 0.45,
	);
	const acutanceNorm = clamp01((acutanceRaw - 0.38) / (1.25 - 0.38));
	const patchNorm = clamp01((patchSharpnessP95Raw - 40) / (900 - 40));
	const blockPenalty =
		blockinessRaw > 1.2 ? clamp01((blockinessRaw - 1.2) / 0.75) * 24 : 0;

	const rawScore =
		resNorm * 46 + acutanceNorm * 34 + patchNorm * 20 - blockPenalty;
	const technicalScore =
		Math.round(Math.max(0, Math.min(100, rawScore)) * 10) / 10;

	let technicalGrade: ImageTechnicalGrade;
	if (
		nativeW < cfg.minDegradedWidth ||
		nativeH < cfg.minDegradedHeight ||
		(patchSharpnessP95Raw < 32 && acutanceRaw < 0.42) ||
		blockinessRaw > cfg.maxDegradedBlockiness
	) {
		technicalGrade = "degraded";
	} else if (
		visible.width >= cfg.minFullBleedVisibleWidth &&
		visible.height >= cfg.minFullBleedVisibleHeight &&
		acutanceRaw >= cfg.minFullBleedAcutance &&
		patchSharpnessP95Raw >= cfg.minFullBleedPatchSharpnessP95 &&
		blockinessRaw <= cfg.maxFullBleedBlockiness
	) {
		technicalGrade = "full_bleed";
	} else if (
		visible.width >= cfg.minGridTileVisibleWidth &&
		visible.height >= cfg.minGridTileVisibleHeight &&
		acutanceRaw >= cfg.minGridTileAcutance &&
		patchSharpnessP95Raw >= cfg.minGridTilePatchSharpnessP95 &&
		blockinessRaw <= cfg.maxGridTileBlockiness
	) {
		technicalGrade = "grid_tile";
	} else {
		technicalGrade = "thumb_only";
	}

	return {
		width: nativeW,
		height: nativeH,
		visibleWidth: visible.width,
		visibleHeight: visible.height,
		orientation,
		acutance,
		patchSharpnessP95,
		blockiness,
		technicalScore,
		technicalGrade,
	};
}

interface SharpPipelineLike {
	metadata(): Promise<{ width?: number; height?: number }>;
	resize(
		width: number,
		height: number,
		options?: {
			fit?: "fill" | "inside";
			kernel?: "lanczos3";
			withoutEnlargement?: boolean;
		},
	): SharpPipelineLike;
	greyscale(): SharpPipelineLike;
	raw(): SharpPipelineLike;
	toBuffer(options?: { resolveWithObject?: false }): Promise<Buffer>;
}

type SharpFactoryLike = (
	input: Buffer | Uint8Array,
	options?: { failOn?: "none" },
) => SharpPipelineLike;

let cachedSharpFactory: SharpFactoryLike | null | undefined;

function resolveOptionalSharp(
	extraRoots?: readonly string[],
): SharpFactoryLike | null {
	if (
		cachedSharpFactory !== undefined &&
		(!extraRoots || extraRoots.length === 0)
	) {
		return cachedSharpFactory;
	}
	const roots = [...(extraRoots ?? []), process.cwd()];
	for (const root of roots) {
		const pkgJson = path.resolve(root, "package.json");
		if (!existsSync(pkgJson)) continue;
		try {
			const req = createRequire(pkgJson);
			const loaded = req("sharp") as SharpFactoryLike;
			if (!extraRoots || extraRoots.length === 0) {
				cachedSharpFactory = loaded;
			}
			return loaded;
		} catch {
			// continue searching candidate roots
		}
	}
	if (!extraRoots || extraRoots.length === 0) {
		cachedSharpFactory = null;
	}
	return null;
}

/**
 * Assess pixel-level technical quality of an encoded image buffer (JPEG, PNG,
 * WebP, GIF, AVIF, TIFF). Uses `sharp` when available in the workspace for full
 * luminance acutance / patch-sharpness / DCT-blockiness analysis, and degrades
 * gracefully to zero-dependency binary header inspection when `sharp` is absent.
 */
export async function assessImageQuality(
	bytes: Uint8Array,
	options?: AssessImageQualityOptions,
): Promise<ImageQualityAssessment> {
	const cfg = resolveThresholds(options);
	const headerDims = readImageHeaderDimensions(bytes);
	const sharp = resolveOptionalSharp(options?.sharpSearchRoots);

	if (sharp) {
		try {
			const meta = await sharp(bytes, { failOn: "none" }).metadata();
			const nativeW = meta.width ?? headerDims?.width ?? 1;
			const nativeH = meta.height ?? headerDims?.height ?? 1;
			const longest = Math.max(nativeW, nativeH, 1);
			const scale =
				longest > cfg.maxAnalysisEdge ? cfg.maxAnalysisEdge / longest : 1;
			const analysisW = Math.max(1, Math.round(nativeW * scale));
			const analysisH = Math.max(1, Math.round(nativeH * scale));

			let pipeline = sharp(bytes, { failOn: "none" });
			if (scale < 1) {
				pipeline = pipeline.resize(analysisW, analysisH, {
					fit: "fill",
					kernel: "lanczos3",
				});
			}
			const rawGray = await pipeline.greyscale().raw().toBuffer();
			return assessImageQualityFromGrayscale(
				new Uint8Array(rawGray.buffer, rawGray.byteOffset, rawGray.byteLength),
				analysisW,
				analysisH,
				{ width: nativeW, height: nativeH },
				{ ...options, isNativeScale: scale === 1 },
			);
		} catch {
			// fall back to header dimensions below
		}
	}

	const fallbackDims = headerDims ?? { width: 1, height: 1 };
	return assessImageQualityFromGrayscale(
		new Uint8Array(0),
		fallbackDims.width,
		fallbackDims.height,
		fallbackDims,
		options,
	);
}

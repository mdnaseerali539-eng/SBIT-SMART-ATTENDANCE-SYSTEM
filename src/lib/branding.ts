export const OFFICIAL_COLLEGE_LOGO_URL =
  '/assets/aistudio/WhatsApp_Image_2026-11-28_at_9.12.30_PM_266897cb.jpeg';

const LEGACY_PLACEHOLDER_LOGOS = new Set([
  '/src/assets/images/sbist_college_crest_1795533458624.jpg',
  'src/assets/images/sbist_college_crest_1795533458624.jpg',
]);

export function resolveCollegeLogoUrl(url?: string | null): string {
  const trimmed = typeof url === 'string' ? url.trim() : '';
  if (!trimmed || LEGACY_PLACEHOLDER_LOGOS.has(trimmed)) {
    return OFFICIAL_COLLEGE_LOGO_URL;
  }
  return trimmed;
}

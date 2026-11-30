export const TELEGRAM_URL = "https://t.me/VizitoSignalasBot";

export const repoUrl = "https://github.com/novio-studio/vizito-signalas";
export const repoPublic = false;

// Set to a URL string to show the matching support button.
export const support: { kofi: string | null; githubSponsors: string | null } = {
  kofi: "https://ko-fi.com/noviostudio",
  githubSponsors: null,
};
export const hasSupport = Boolean(support.kofi || support.githubSponsors);

export const contactEmail: string | null = "labas@vizitosignalas.lt";
export const noviUrl: string | null = "https://novio.lt";
export const authorUrl: string | null = "https://github.com/northlamp";

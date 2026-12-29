/**
 * SkyLocker Cloud (backend server) is opt-in and defaults to false so static
 * deployments (such as Cloudflare Pages) make zero /api requests.
 * Set VITE_CLOUD_ENABLED=true only when running the Express backend.
 */
export const CLOUD_ENABLED = import.meta.env.VITE_CLOUD_ENABLED === "true";

/**
 * TEMPORARY (29 Dec 2026): Email/Cloud mode maintenance while AWS backend is down.
 * Set to false (one line) + redeploy to instantly restore Email mode.
 */
export const EMAIL_MAINTENANCE = true;
export const EMAIL_MAINTENANCE_MESSAGE =
  "Site maintenance (heavy load) — Email mode will be back soon. Please use the Telegram (Self Host) method till then.";

export const SUPPORT_UPI_ID = "xtanmay@fam";
export const SUPPORT_UPI_URL = `upi://pay?pa=${encodeURIComponent(SUPPORT_UPI_ID)}&pn=SkyLocker&cu=INR`;

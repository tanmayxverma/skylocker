/**
 * SkyLocker Cloud (backend server) is opt-in and defaults to false so static
 * deployments (such as Cloudflare Pages) make zero /api requests.
 * Set VITE_CLOUD_ENABLED=true only when running the Express backend.
 */
export const CLOUD_ENABLED = import.meta.env.VITE_CLOUD_ENABLED === "true";

export const GOOGLE_CLIENT_ID = (import.meta.env.VITE_GOOGLE_CLIENT_ID ?? "").trim();

export const SUPPORT_UPI_ID = "xtanmay@fam";
export const SUPPORT_UPI_URL = `upi://pay?pa=${encodeURIComponent(SUPPORT_UPI_ID)}&pn=SkyLocker&cu=INR`;

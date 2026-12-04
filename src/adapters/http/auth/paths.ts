import { resolve } from "node:path";
import { defaultRoot } from "../../../app.js";

/** 소유자 로그인 정보 파일 (data/는 git 제외) */
export const ownerPath = () => process.env.MAILFOLD_OWNER_FILE ?? resolve(defaultRoot(), "data", "owner-auth.json");
/** OAuth client·token 저장 파일 */
export const authDbPath = () => process.env.MAILFOLD_AUTH_DB ?? resolve(defaultRoot(), "data", "mailfold-auth.sqlite");

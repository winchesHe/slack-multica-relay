import {
  serve,
  type VercelLikeRequest,
  type VercelLikeResponse,
} from "../../src/vercel.js";
import { acceptMulticaEvent } from "../../src/output-reply.js";

export const config = { api: { bodyParser: false } };

export default async function handler(
  request: VercelLikeRequest,
  response: VercelLikeResponse,
): Promise<void> {
  await serve(request, response, acceptMulticaEvent);
}

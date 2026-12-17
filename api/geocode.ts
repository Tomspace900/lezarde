import { handleGeocodeRequest } from '../server/engine.js';

export async function GET(request: Request): Promise<Response> {
  return handleGeocodeRequest(request);
}

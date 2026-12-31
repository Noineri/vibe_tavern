import { apiFetch, getGatewayBaseUrl, getMobileToken } from "./client.js";

export async function uploadAsset(file: File): Promise<{ assetId: string; url: string; tokenCount?: number }> {
  const formData = new FormData();
  formData.append("file", file);
  const baseUrl = getGatewayBaseUrl();
  const token = getMobileToken();
  const response = await apiFetch(`${baseUrl}/api/assets/upload`, {
    method: "POST",
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    body: formData,
  });
  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Asset upload failed (${response.status}): ${errorBody}`);
  }
  return response.json();
}

export async function readAssetText(assetId: string, signal?: AbortSignal): Promise<string> {
  const baseUrl = getGatewayBaseUrl();
  const response = await apiFetch(`${baseUrl}/api/assets/${encodeURIComponent(assetId)}`, {
    ...(signal !== undefined ? { signal } : {}),
  });
  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    throw new Error(`Asset read failed (${response.status})${errorBody ? `: ${errorBody}` : ""}`);
  }
  return response.text();
}

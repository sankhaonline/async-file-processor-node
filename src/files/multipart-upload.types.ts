export interface MultipartInitiateRequest {
  fileName: string;
  fileSizeBytes: number;
  contentType?: string;
}

export interface MultipartInitiateResponse {
  jobId: string;
  status: 'PENDING' | 'PROCESSING' | 'DONE' | 'FAILED';
  correlationId: string;
  partSizeBytes: number;
  totalParts: number;
  expiresInSeconds: number;
}

export interface MultipartSignPartsRequest {
  partNumbers: number[];
}

export interface MultipartSignedPart {
  partNumber: number;
  url: string;
}

export interface MultipartSignPartsResponse {
  jobId: string;
  expiresInSeconds: number;
  parts: MultipartSignedPart[];
}

export interface MultipartCompletedPart {
  partNumber: number;
  eTag: string;
}

export interface MultipartCompleteRequest {
  parts: MultipartCompletedPart[];
}

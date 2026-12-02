'use client';
import { UploadDropzone } from '@uploadthing/react';

export function LicenseUploader({ onError }: { onError: (msg: string) => void }) {
  return (
    <UploadDropzone
      endpoint="licenseDoc"
      onClientUploadComplete={(res: unknown) => console.log(res)}
      onUploadError={(err: Error) => onError(err.message)}
    />
  );
}

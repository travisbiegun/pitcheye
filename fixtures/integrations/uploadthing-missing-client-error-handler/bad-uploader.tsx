'use client';
import { UploadDropzone } from '@uploadthing/react';

export function LicenseUploader() {
  return (
    <UploadDropzone
      endpoint="licenseDoc"
      onClientUploadComplete={(res: unknown) => console.log(res)}
    />
  );
}

import { createUploadthing, type FileRouter } from 'uploadthing/next';

const f = createUploadthing();

export const ourFileRouter = {
  licenseDoc: f({ pdf: { maxFileSize: '8MB' } })
    .middleware(async () => {
      return { uploadedAt: Date.now() };
    })
    .onUploadComplete(async ({ file }) => {
      return { url: file.ufsUrl };
    }),
} satisfies FileRouter;

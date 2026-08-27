"use client";

import { useCallback, useRef, useState } from "react";
import { ImagePlus, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

export type LocalImage = {
  file: File;
  previewUrl: string;
};

export default function UploadZone({
  images,
  onChange,
  max = 5,
}: {
  images: LocalImage[];
  onChange: (images: LocalImage[]) => void;
  max?: number;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const addFiles = useCallback(
    (files: FileList | null) => {
      if (!files) return;
      const accepted: LocalImage[] = [];
      for (const file of Array.from(files)) {
        if (!file.type.startsWith("image/")) continue;
        if (images.length + accepted.length >= max) break;
        accepted.push({ file, previewUrl: URL.createObjectURL(file) });
      }
      onChange([...images, ...accepted]);
    },
    [images, max, onChange],
  );

  const removeAt = (index: number) => {
    URL.revokeObjectURL(images[index].previewUrl);
    onChange(images.filter((_, i) => i !== index));
  };

  return (
    <div className="flex flex-col gap-4">
      <div
        role="button"
        tabIndex={0}
        aria-label="Upload product images"
        onClick={() => inputRef.current?.click()}
        onKeyDown={(e) => e.key === "Enter" && inputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          addFiles(e.dataTransfer.files);
        }}
        className={cn(
          "flex cursor-pointer flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed p-10 text-center transition-colors",
          dragging
            ? "border-primary bg-primary/10"
            : "border-border bg-card hover:border-primary/50",
        )}
      >
        <div className="rounded-full bg-muted p-4">
          <ImagePlus className="size-7 text-primary" />
        </div>
        <p className="font-medium">Drop product images here or click to browse</p>
        <p className="text-sm text-muted-foreground">
          JPG / PNG / WebP · up to {max} images · max 10MB each
        </p>
        <input
          ref={inputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          multiple
          hidden
          onChange={(e) => {
            addFiles(e.target.files);
            e.target.value = "";
          }}
        />
      </div>

      {images.length > 0 && (
        <ul className="grid grid-cols-3 gap-3 sm:grid-cols-5" aria-label="Selected images">
          {images.map((img, i) => (
            <li
              key={img.previewUrl}
              className="group relative aspect-square overflow-hidden rounded-xl border bg-card"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={img.previewUrl}
                alt={`Product image ${i + 1}`}
                className="h-full w-full object-cover"
              />
              <Button
                type="button"
                variant="secondary"
                size="icon-xs"
                onClick={() => removeAt(i)}
                aria-label={`Remove image ${i + 1}`}
                className="absolute top-1.5 right-1.5 rounded-full bg-black/70 text-white opacity-0 transition-opacity hover:bg-black/80 group-hover:opacity-100 focus:opacity-100"
              >
                <X />
              </Button>
              <span className="absolute bottom-1.5 left-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white">
                Image {i}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

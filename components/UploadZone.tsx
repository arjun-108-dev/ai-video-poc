"use client";

import { useCallback, useRef, useState } from "react";
import { ImagePlus, X } from "lucide-react";
import { cn } from "@/lib/utils";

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
    <div>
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
          "flex cursor-pointer flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed p-10 text-center transition-colors",
          dragging
            ? "border-violet-400 bg-violet-500/10"
            : "border-zinc-700 bg-zinc-900 hover:border-zinc-500",
        )}
      >
        <div className="rounded-full bg-zinc-800 p-4">
          <ImagePlus className="h-7 w-7 text-violet-300" />
        </div>
        <p className="font-medium text-zinc-200">
          Drop product images here or click to browse
        </p>
        <p className="text-sm text-zinc-500">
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
        <ul className="mt-4 grid grid-cols-3 gap-3 sm:grid-cols-5" aria-label="Selected images">
          {images.map((img, i) => (
            <li key={img.previewUrl} className="group relative aspect-square overflow-hidden rounded-xl border border-zinc-700">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={img.previewUrl}
                alt={`Product image ${i + 1}`}
                className="h-full w-full object-cover"
              />
              <button
                type="button"
                onClick={() => removeAt(i)}
                aria-label={`Remove image ${i + 1}`}
                className="absolute top-1.5 right-1.5 rounded-full bg-black/70 p-1 text-white opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100"
              >
                <X className="h-4 w-4" />
              </button>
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

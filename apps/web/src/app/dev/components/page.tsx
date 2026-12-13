import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Gallery } from "../../../stories/gallery";

export const metadata: Metadata = { title: "Development component gallery" };

export default function ComponentGallery() {
  if (process.env.NODE_ENV !== "development") notFound();
  return <Gallery />;
}

import type { Metadata } from "next";
import { DemoBanner } from "@/components/layout/demo-banner";
import { fontVariables } from "./fonts";
import "./globals.css";

export const metadata: Metadata = {
  title: "PruittHealth · AI Demos",
  description:
    "Demo prototypes — State Survey Automation and the AI Command Center (Financial Insights & Survey Intelligence).",
};

/**
 * Root layout carries only fonts, global styles, and the demo banner.
 * Each app surface brings its own shell: the survey suite's sidebar lives in
 * (survey)/layout.tsx; the Financial AI Command Center's independent chrome
 * lives in financial/layout.tsx.
 */
export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={fontVariables}>
      <body className="bg-ph-gray-50 text-ph-ink">
        <DemoBanner />
        {children}
      </body>
    </html>
  );
}

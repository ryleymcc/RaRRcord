import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "RaRRcord",
  description: "Private community messaging, voice, and screen sharing.",
  icons: { icon: "/favicon.svg", apple: "/icons/apple-touch-icon.png" },
};
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en" suppressHydrationWarning>
    <head>
      {/* Restore the browser's theme before the first paint. */}
      {/* eslint-disable-next-line @next/next/no-sync-scripts */}
      <script src="/appearance.js" />
      {/* Installable app (PWA): manifest, install colours, and iOS home-screen behaviour. */}
      <link rel="manifest" href="/manifest.webmanifest" />
      <meta name="theme-color" content="#121214" />
      <meta name="mobile-web-app-capable" content="yes" />
      <meta name="apple-mobile-web-app-capable" content="yes" />
      <meta name="apple-mobile-web-app-title" content="RaRRcord" />
      <meta name="apple-mobile-web-app-status-bar-style" content="black" />
      <script src="/pwa.js" defer />
    </head>
    <body>{children}</body>
  </html>;
}

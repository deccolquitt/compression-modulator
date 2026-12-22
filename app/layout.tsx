import type { Metadata } from 'next';
import './y7.css';
import './globals.css';

export const metadata: Metadata = {
  title: 'Compression Modulator',
  description:
    'Break a video into frames, destroy each one with a randomised two-pass JPEG compression, and put it back together at whatever framerate you like. Runs entirely in your browser.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}

import Link from "next/link";

export default function Privacy() {
  return <main className="entry"><article className="entry-card"><h1>RaRRcord privacy</h1><p>RaRRcord uses its configured sign-in provider to recognize your account. On standalone installations, passwords are stored as salted password hashes, not plaintext. RaRRcord does not request access to your ChatGPT history or connected apps.</p><p>RaRRcord stores your profile, preferences, community membership, messages and files you share. Administrators can view membership activity and moderation history. Your browser asks before starting capture. Voice, camera and screen video travel over encrypted WebRTC connections. RaRRcord does not record media.</p><Link href="/">Return to RaRRcord</Link></article></main>;
}

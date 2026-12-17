import ProfilePageClient from "../../components/pages/ProfilePageClient.jsx";

export default async function ProfilePage({searchParams}) {
  return <ProfilePageClient initialTab={(await searchParams)?.tab} />;
}

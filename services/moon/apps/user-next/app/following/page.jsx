import PageClient from "../../components/pages/FollowingPageClient.jsx";

/** Render URL-owned reader tracking filters. */
export default async function Page({searchParams}) {
  return <PageClient initialSearchParams={await searchParams} />;
}

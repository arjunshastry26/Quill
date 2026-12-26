import { useEffect, useState } from "react";

export function BlobImage(props: { blob: Blob; alt: string; className?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const next = URL.createObjectURL(props.blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [props.blob]);
  if (!url) return <div className={props.className} />;
  return <img src={url} alt={props.alt} className={props.className} />;
}

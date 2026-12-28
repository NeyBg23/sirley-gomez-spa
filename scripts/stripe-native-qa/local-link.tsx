// Only the isolated browser bundle uses this shim (ordinary anchors).
import React from "react";
export default function LocalLink({href,children,...rest}:React.AnchorHTMLAttributes<HTMLAnchorElement>){
  return <a href={href} {...rest}>{children}</a>;
}

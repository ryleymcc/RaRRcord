export function videoContentType(filename:string){
  const extension=/\.([^.]+)$/.exec(filename)?.[1].toLowerCase();
  switch(extension){
    case "mp4": return "video/mp4";
    case "webm": return "video/webm";
    case "ogv": return "video/ogg";
    case "mov": return "video/quicktime";
    default: return undefined;
  }
}

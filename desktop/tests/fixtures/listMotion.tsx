import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { useListMotion } from "../../src/hooks/useListMotion";
import { setExpressiveMotion } from "../../src/utils/motion";

setExpressiveMotion(true);

function List() {
  const [{ ids, arrangement }, setList] = useState({ ids: ["A", "B", "C", "D", "E"], arrangement: "" as string | null });
  const list = useRef<HTMLDivElement>(null);
  useListMotion(() => list.current, ids, arrangement, null);
  Object.assign(window, { setList });
  return <div ref={list}>{ids.map(id => <div key={id} className="row" data-track-id={id}>{id}</div>)}</div>;
}

createRoot(document.querySelector("main")!).render(<List />);

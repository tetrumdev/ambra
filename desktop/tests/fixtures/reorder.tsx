import { useState } from "react";
import { createRoot } from "react-dom/client";
import { useTrackReorder } from "../../src/hooks/useTrackReorder";

function List() {
  const [ids, setIds] = useState(["A", "B", "C", "D", "E"]);
  const { onPointerDown } = useTrackReorder(ids, setIds, () => {});
  return <div>{ids.map((id, index) => (
    <div key={id} className="row" data-track-id={id} onPointerDown={event => onPointerDown(event, index)}>
      <span className="trackName">{id}</span>
    </div>
  ))}</div>;
}

createRoot(document.querySelector("main")!).render(<List />);

// The map and its panels, kept alive across "/", "/tag/<number>", "/station/<sig>" and
// "/storning/<id>": going from one to another selects something on the same map instead of
// loading a new one. What's selected comes from the URL, so every train, station and disruption
// has a link.
import type { LayoutProps } from "northstack";
import TrainMap from "../components/TrainMap";

export default function MapLayout({ children, params }: LayoutProps) {
  return (
    <>
      <TrainMap train={params.number} station={params.sig} disruption={params.id} />
      {children}
    </>
  );
}

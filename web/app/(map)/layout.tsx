// The map and its panels, kept alive across "/", "/tag/<number>" and "/station/<sig>": going from
// one to another selects something on the same map instead of loading a new one. What's selected
// comes from the URL, so every train and station has a link.
import type { LayoutProps } from "northstack";
import TrainMap from "../components/TrainMap";

export default function MapLayout({ children, params }: LayoutProps) {
  return (
    <>
      <TrainMap train={params.number} station={params.sig} />
      {children}
    </>
  );
}

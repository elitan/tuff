-- How late each running train is: minutes behind its timetable at its latest report or
-- forecast (NULL: nothing reported yet). Filled when the trains are refreshed.
ALTER TABLE trains ADD COLUMN delay_min INTEGER;

CREATE TABLE disruptions ( -- Ongoing railway disruptions (Trafikverket's OperativeEvent), refreshed every 5 minutes. @name(DisruptionRow)
    -- Trafikverket's event id, e.g. "O261213-036".
    id          TEXT PRIMARY KEY NOT NULL,
    -- The cause, e.g. "Spårväxel".
    reason      TEXT NOT NULL,
    -- Public headline, when Trafikverket has written one.
    header      TEXT,
    -- Public description, when Trafikverket has written one.
    description TEXT,
    -- Where: "Kil – Skåre", or a single place.
    place       TEXT NOT NULL,
    started_at  TIMESTAMP NOT NULL,
    -- When traffic is expected to be back to normal, if Trafikverket has said.
    ends_at     TIMESTAMP,
    lat         REAL NOT NULL,
    lon         REAL NOT NULL,
    -- The affected railway, along the rails: [[[lat, lon], ...], ...].
    lines       JSON NOT NULL
);

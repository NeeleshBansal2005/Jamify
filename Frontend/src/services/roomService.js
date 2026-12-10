const API_URL = import.meta.env.VITE_API_URL || "http://localhost:5000";

export const getRooms = async () => {

  const res = await fetch(`${API_URL}/rooms`);

  const data = await res.json();

  return data;
};
export const getRoomById = async (id) => {
    const res = await fetch(`${API_URL}/rooms/${id}`);
    const data = await res.json();
    return data;
}
export const joinRoom = async (roomId) => {
  const res = await fetch(`${API_URL}/rooms/${roomId}/join`, {
    method: "POST",
    credentials: "include"
  });
  const data = await res.json();

  if (!res.ok) {
    throw new Error(data.error || "Failed to join room");
  }

  return data;
};

export const addsongToQueue = async (roomId, song) => {
  const res = await fetch(`${API_URL}/rooms/${roomId}/queue`, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(song)
  });

  const data = await res.json();

  // Convert unsuccessful HTTP responses into errors
  // so the component's catch block can handle them.
  if (!res.ok) {
    throw new Error(data.error || "Failed to add song");
  }

  return data;
};

export const removeSongfromqueue = async (roomId, songId) => {
    const res = await fetch(`${API_URL}/rooms/${roomId}/queue/${songId}`, {
        method: "DELETE",
        credentials: "include",
        headers: {
            "Content-Type": "application/json"
        }
    });
    const data = await res.json();

    if (!res.ok) {
      throw new Error(data.error || "Failed to remove song");
    }

    return data;
}

export const leaveRoom = async (roomId) => {
  const res = await fetch(`${API_URL}/rooms/${roomId}/leave`, {
    method: "POST",
    credentials: "include",
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Failed to leave room");
  return data;
};

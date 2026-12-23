"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { subscribeToAuthors } from "@/lib/authors";

export function useAuthors(explicitModuleId) {
    const [authors, setAuthors] = useState([]);
    // # AuthorSelector calls this without an id; fall back to the /cms/[module] route.
    const params = useParams();
    const moduleId = explicitModuleId || params?.module;

    useEffect(() => {
        if (!moduleId) return;
        const unsubscribe = subscribeToAuthors(moduleId, setAuthors, console.error);
        return () => unsubscribe();
    }, [moduleId]);

    return authors;
}

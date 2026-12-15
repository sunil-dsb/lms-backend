import { inArray, eq, and, ne } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  employees,
  locations,
  jobs,
  stations,
  employeeSuperiors,
  supervisorManagers,
} from '../../db/index.ts';
import {
  getEmployeeSupervisors,
  getSupervisorManagers,
  getSupervisorSubordinates,
} from '../../services/employee/employee.service.ts';

export function publicEmployee(
  e: Readonly<typeof employees.$inferSelect>,
  maskSin = true,
) {
  let formattedSin = e.sinNumber ?? null;
  if (maskSin && formattedSin) {
    formattedSin = formattedSin.replace(
      /^(\d{3})-?(\d{3})-?(\d{3})$/,
      '***-***-$3',
    );
  }

  return {
    id: e.id,
    name: e.name,
    email: e.email,
    employeeCode: e.employeeCode,
    locationId: e.locationId,
    role: e.role,
    languagePref: e.languagePref,
    status: e.status,
    dateOfBirth: e.dateOfBirth ?? null,
    fathersName: e.fathersName ?? null,
    gender: e.gender ?? null,
    address: e.address ?? null,
    phoneNumber: e.phoneNumber ?? null,
    emergencyContactName: e.emergencyContactName ?? null,
    emergencyContactRelation: e.emergencyContactRelation ?? null,
    emergencyContactPhone: e.emergencyContactPhone ?? null,
    startDate: e.startDate ?? null,
    sinNumber: formattedSin,
    hourlyRate: e.hourlyRate != null ? String(e.hourlyRate) : null,
    jobIds: e.jobIds ?? [],
    roleIds: e.jobIds ?? [],
    stationIds: e.stationIds ?? [],
    createdAt: e.createdAt.toISOString(),
    deactivatedAt: e.deactivatedAt ? e.deactivatedAt.toISOString() : null,
  };
}

export async function getJobsAndStationsMap(
  jobIds: (string | null | undefined)[],
  stationIds: (string | null | undefined)[],
) {
  const uniqueJobIds = [
    ...new Set(jobIds.filter((id): id is string => Boolean(id))),
  ];
  const uniqueStationIds = [
    ...new Set(stationIds.filter((id): id is string => Boolean(id))),
  ];

  const [jobRows, stationRows] = await Promise.all([
    uniqueJobIds.length > 0
      ? db
          .select({ id: jobs.id, name: jobs.name })
          .from(jobs)
          .where(inArray(jobs.id, uniqueJobIds))
      : Promise.resolve([]),
    uniqueStationIds.length > 0
      ? db
          .select({ id: stations.id, name: stations.name })
          .from(stations)
          .where(inArray(stations.id, uniqueStationIds))
      : Promise.resolve([]),
  ]);

  const jobMap = new Map<string, { id: string; name: string }>();
  for (const j of jobRows) {
    jobMap.set(j.id, { id: j.id, name: j.name });
  }

  const stationMap = new Map<string, { id: string; name: string }>();
  for (const s of stationRows) {
    stationMap.set(s.id, { id: s.id, name: s.name });
  }

  return { jobMap, stationMap };
}

export async function buildEmployeeResponse(
  employee: typeof employees.$inferSelect,
  locationName?: string | null,
  viewerRole?: string,
) {
  let locName = locationName;
  if (locName === undefined && employee.locationId) {
    const [loc] = await db
      .select({ name: locations.name })
      .from(locations)
      .where(eq(locations.id, employee.locationId))
      .limit(1);
    locName = loc?.name ?? null;
  }

  const [
    { jobMap, stationMap },
    supervisorsList,
    managersList,
    directSubordinates,
    directEmployeeRows,
  ] = await Promise.all([
    getJobsAndStationsMap(employee.jobIds || [], employee.stationIds || []),
    getEmployeeSupervisors(employee.id),
    getSupervisorManagers(employee.id),
    employee.role === 'supervisor'
      ? getSupervisorSubordinates(employee.id)
      : employee.role === 'manager'
        ? db
            .select({
              id: employees.id,
              name: employees.name,
              email: employees.email,
              employeeCode: employees.employeeCode,
              locationId: employees.locationId,
              role: employees.role,
              status: employees.status,
            })
            .from(supervisorManagers)
            .innerJoin(
              employees,
              eq(employees.id, supervisorManagers.supervisorId),
            )
            .where(eq(supervisorManagers.managerId, employee.id))
        : Promise.resolve([]),
    employee.role === 'manager'
      ? db
          .select({
            id: employees.id,
            name: employees.name,
            email: employees.email,
            employeeCode: employees.employeeCode,
            locationId: employees.locationId,
            role: employees.role,
            status: employees.status,
          })
          .from(employeeSuperiors)
          .innerJoin(employees, eq(employees.id, employeeSuperiors.employeeId))
          .where(
            and(
              eq(employeeSuperiors.superiorId, employee.id),
              eq(employees.role, 'employee'),
            ),
          )
      : Promise.resolve([]),
  ]);

  // Team rows in the employee detail Team tab need real station labels and
  // (for managers) the number of employees each supervisor oversees.
  const teamMemberIds = Array.from(
    new Set([
      ...directSubordinates.map((member) => member.id),
      ...directEmployeeRows.map((member) => member.id),
    ]),
  );
  const stationNamesById = new Map<string, string[]>();
  const employeeCountById = new Map<string, number>();

  if (teamMemberIds.length > 0) {
    const memberRows = await db
      .select({ id: employees.id, stationIds: employees.stationIds })
      .from(employees)
      .where(inArray(employees.id, teamMemberIds));
    const memberStationIds = Array.from(
      new Set(memberRows.flatMap((row) => row.stationIds ?? [])),
    );
    const [teamStationRows, reportRows] = await Promise.all([
      memberStationIds.length > 0
        ? db
            .select({ id: stations.id, name: stations.name })
            .from(stations)
            .where(inArray(stations.id, memberStationIds))
        : Promise.resolve([]),
      db
        .select({ superiorId: employeeSuperiors.superiorId })
        .from(employeeSuperiors)
        .innerJoin(employees, eq(employees.id, employeeSuperiors.employeeId))
        .where(
          and(
            inArray(employeeSuperiors.superiorId, teamMemberIds),
            eq(employees.role, 'employee'),
            ne(employees.status, 'deactivated'),
          ),
        ),
    ]);
    const teamStationNameMap = new Map(
      teamStationRows.map((row) => [row.id, row.name]),
    );
    for (const row of memberRows) {
      stationNamesById.set(
        row.id,
        (row.stationIds ?? [])
          .map((stationId) => teamStationNameMap.get(stationId))
          .filter((name): name is string => Boolean(name)),
      );
    }
    for (const row of reportRows) {
      employeeCountById.set(
        row.superiorId,
        (employeeCountById.get(row.superiorId) ?? 0) + 1,
      );
    }
  }

  const subordinatesWithMeta = directSubordinates.map((row) => ({
    ...row,
    stationNames: stationNamesById.get(row.id) ?? [],
    employeeCount: employeeCountById.get(row.id) ?? 0,
  }));
  const directEmployeesWithMeta = directEmployeeRows.map((row) => ({
    ...row,
    stationNames: stationNamesById.get(row.id) ?? [],
  }));

  const resolvedJobs = (employee.jobIds || [])
    .map((id) => jobMap.get(id))
    .filter((j): j is { id: string; name: string } => Boolean(j));

  const resolvedStations = (employee.stationIds || [])
    .map((id) => stationMap.get(id))
    .filter((s): s is { id: string; name: string } => Boolean(s));

  const maskSin =
    viewerRole !== 'super_admin' &&
    viewerRole !== 'manager' &&
    viewerRole !== 'self';

  const directSupervisors = supervisorsList.filter((s) => s.role !== 'manager');
  const directManagers =
    employee.role === 'employee'
      ? supervisorsList.filter((s) => s.role === 'manager')
      : managersList;

  return {
    ...publicEmployee(employee, maskSin),
    locationName: locName ?? null,
    roleName: employee.role,
    jobs: resolvedJobs,
    jobIds: employee.jobIds || [],
    roleIds: employee.jobIds || [],
    stations: resolvedStations,
    stationIds: employee.stationIds || [],
    supervisors: directSupervisors,
    supervisorIds: directSupervisors.map((s) => s.id),
    managers: directManagers,
    managerIds: directManagers.map((m) => m.id),
    subordinates: subordinatesWithMeta,
    subordinateIds: directSubordinates.map((s) => s.id),
    directEmployees: directEmployeesWithMeta,
    directEmployeeIds: directEmployeeRows.map((e) => e.id),
  };
}

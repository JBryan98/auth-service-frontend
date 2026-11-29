
import {
  HttpEvent,
  HttpHandlerFn,
  HttpInterceptorFn,
  HttpRequest,
  HttpStatusCode,
} from '@angular/common/http';

import { inject } from '@angular/core';
import {
  EMPTY,
  Observable,
  catchError,
  finalize,
  map,
  shareReplay,
  switchMap,
  throwError,
  timeout,
} from 'rxjs';

import { Router } from '@angular/router';
import { NotificationService } from '../../shared/services/notification';
import { ApiError } from '../error/ErrorResponse';
import { AuthService } from '../services/auth';

/**
 * Observable compartido de renovación.
 *
 * Mientras exista una renovación en curso, todas las solicitudes
 * que reciban EXPIRED_JWT se suscribirán al mismo observable.
 */
let refreshInFlight$: Observable<string> | null = null;
let isLoggingOut = false;

export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const authService = inject(AuthService);
  const notificationService = inject(NotificationService);
  const router = inject(Router);

  // Evita interceptar las operaciones propias de autenticación.
  if (isAuthEndpoint(req)) {
    return next(req);
  }

  const accessToken = authService.getToken();

  const authRequest = accessToken
    ? addTokenHeader(req, accessToken)
    : req;

  return next(authRequest).pipe(
    catchError((error: unknown) => {
      // Los errores que no sean ApiError se propagan directamente.
      if (!(error instanceof ApiError)) {
        return throwError(() => error);
      }

      if (error.status !== HttpStatusCode.Unauthorized) {
        return throwError(() => error);
      }

      // Error funcional de autenticación:
      // no debe provocar un refresh ni cerrar la sesión.
      if (error.code === 'BAD_CREDENTIALS') {
        return throwError(() => error);
      }

      // El access token expiró.
      if (error.code === 'EXPIRED_JWT') {
        return handleJwtExpired(
          authRequest,
          accessToken,
          error,
          next,
          authService,
          notificationService,
          router,
        );
      }

      // Cualquier otro 401 supone que la sesión no es válida.
      if (accessToken) {
        handleForceLogout(
          authService,
          router,
          notificationService,
        );
      }

      return throwError(() => error);
    }),
  );
};

/**
 * Añade el JWT al encabezado Authorization.
 */
function addTokenHeader<T>(
  req: HttpRequest<T>,
  token: string,
): HttpRequest<T> {
  return req.clone({
    setHeaders: {
      Authorization: `Bearer ${token}`,
    },
  });
}

/**
 * Identifica los endpoints que no requieren el JWT del usuario.
 */
function isAuthEndpoint(req: HttpRequest<unknown>): boolean {
  const url = req.url.split('?')[0].replace(/\/+$/, '');

  return [
    '/auth/login',
    '/auth/refresh-token',
    '/auth/logout',
  ].some((endpoint) => url.endsWith(endpoint));
}

/**
 * Gestiona la expiración del access token.
 */
function handleJwtExpired(
  req: HttpRequest<unknown>,
  sentAccessToken: string | null,
  originalError: ApiError,
  next: HttpHandlerFn,
  authService: AuthService,
  notificationService: NotificationService,
  router: Router,
): Observable<HttpEvent<unknown>> {
  const currentAccessToken = authService.getToken();

  /**
   * Caso importante:
   * Otra solicitud pudo haber renovado el token antes de que
   * esta solicitud recibiera su respuesta 401.
   *
   * En ese caso no necesitamos hacer otro refresh.
   */
  if (
    currentAccessToken &&
    currentAccessToken !== sentAccessToken
  ) {
    return retryWithToken(
      req,
      next,
      currentAccessToken,
      authService,
      notificationService,
      router,
    );
  }

  // No intentamos renovar si la solicitud se envió sin access token.
  if (!sentAccessToken) {
    return throwError(() => originalError);
  }

  return getSharedRefreshToken(
    authService,
    notificationService,
    router,
  ).pipe(
    switchMap((newAccessToken) =>
      retryWithToken(
        req,
        next,
        newAccessToken,
        authService,
        notificationService,
        router,
      ),
    ),
  );
}

/**
 * Devuelve el mismo observable para todas las solicitudes
 * que necesiten renovar el access token simultáneamente.
 */
function getSharedRefreshToken(
  authService: AuthService,
  notificationService: NotificationService,
  router: Router,
): Observable<string> {
  if (!refreshInFlight$) {
    refreshInFlight$ = authService.refreshToken().pipe(
      map((response) => response.accessToken),

      catchError((error: unknown) => {
        // El refresh token expiró, fue revocado o es inválido.
        if (
          error instanceof ApiError &&
          error.status === HttpStatusCode.Unauthorized
        ) {
          handleForceLogout(
            authService,
            router,
            notificationService,
          );
        }

        return throwError(() => error);
      }),

      // Se ejecuta una sola vez cuando termina el origen compartido.
      finalize(() => {
        refreshInFlight$ = null;
      }),

      // Una única petición HTTP para todos los suscriptores.
      shareReplay({
        bufferSize: 1,
        refCount: false,
      }),
    );
  }

  return refreshInFlight$;
}

/**
 * Reintenta la solicitud original con el nuevo access token.
 */
function retryWithToken(
  req: HttpRequest<unknown>,
  next: HttpHandlerFn,
  accessToken: string,
  authService: AuthService,
  notificationService: NotificationService,
  router: Router,
): Observable<HttpEvent<unknown>> {
  return next(addTokenHeader(req, accessToken)).pipe(
    catchError((error: unknown) => {
      /**
       * Si incluso el token recién emitido es rechazado como expirado,
       * evitamos entrar en un ciclo de reintentos.
       */
      if (
        error instanceof ApiError &&
        error.status === HttpStatusCode.Unauthorized &&
        error.code === 'EXPIRED_JWT'
      ) {
        handleForceLogout(
          authService,
          router,
          notificationService,
        );
      }

      return throwError(() => error);
    }),
  );
}


/**
 * Cierra la sesión local e intenta revocar la sesión en el backend.
 */
function handleForceLogout(
  authService: AuthService,
  router: Router,
  notificationService: NotificationService,
): void {
  // Evita ejecutar múltiples logout ante errores concurrentes.
  if (isLoggingOut) {
    return;
  }

  isLoggingOut = true;

  const returnUrl = router.url;

  notificationService.error(
    'Tu sesión ha expirado. Por favor, inicia sesión nuevamente.',
  );

  authService
    .logout()
    .pipe(
      // El logout remoto es una operación de mejor esfuerzo.
      // No permitimos que una petición que no responde bloquee
      // indefinidamente la finalización de esta operación.
      timeout({ first: 5000 }),

      catchError((error: unknown) => {
        console.error(
          'No se pudo completar el cierre de sesión en el backend.',
          error,
        );

        // Aunque el backend falle, mantenemos el cierre local.
        return EMPTY;
      }),

      finalize(() => {
        isLoggingOut = false;
      }),
    )
    .subscribe();

  // No esperamos la respuesta del backend para redirigir.
  void router.navigate(['/login'], {
    queryParams: { returnUrl },
    replaceUrl: true,
  });
}

